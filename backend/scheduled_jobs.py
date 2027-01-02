"""Run due daily jobs from a short-lived container on either hosting platform.

Invoke every 15 minutes. A successful UTC day is recorded in PostgreSQL so a
missed timer firing can run later that day, and overlapping invocations do not
send the same batch concurrently. The date marker follows the work: retries
after a crash may repeat an external send, as with the previous web scheduler.
"""
import logging
import json
import os
from contextlib import nullcontext
from datetime import date, datetime, time, timezone

from sqlalchemy import text

import database
from scaffold.models import SystemSettings

logger = logging.getLogger(__name__)


def _notifications(day: date) -> None:
    from scaffold.notifications import send_daily_notifications

    from app.statement_reminders import statement_reminder_events

    from app.annual_summary import annual_summary_events
    def extra_events(user, db, today):
        return statement_reminder_events(user, db, today) + annual_summary_events(user, db, today)
    if not send_daily_notifications(today=day, extra_events=extra_events):
        raise RuntimeError("Daily notifications have undelivered events")


def _admin_digest(day: date) -> None:
    from scaffold.notifications import send_admin_daily_digest

    send_admin_daily_digest(today=day)


def _maintenance(_day: date) -> None:
    from main import _aggregate_old_metrics
    from app.routers.prices import _cleanup_epic_past_estimates
    from scaffold.oauth.cleanup import prune
    from scaffold.sensitive_reports import expire_reports

    _aggregate_old_metrics()
    from app.routers.loans import resize_generated_payoff_sales

    db = database.SessionLocal()
    try:
        _cleanup_epic_past_estimates(db)
        db.commit()
        prune(db)
        expire_reports(db)
        resize_generated_payoff_sales(db)
    finally:
        db.close()


_JOBS = (
    ("maintenance", time(3, 0), 444444444, _maintenance),
    ("notifications", time(7, 0), 555555555, _notifications),
    ("admin_digest", time(7, 0), 666666666, _admin_digest),
)


def _record_runner_state(values: dict[str, str]) -> None:
    db = database.SessionLocal()
    try:
        previous = db.get(SystemSettings, "scheduled:runner:last_results")
        try:
            previous_results = json.loads(previous.value) if previous else {}
            if not isinstance(previous_results, dict):
                previous_results = {}
        except (ValueError, TypeError):
            previous_results = {}
        for name, value in values.items():
            key = f"scheduled:runner:{name}"
            row = db.get(SystemSettings, key)
            if row is None:
                db.add(SystemSettings(key=key, value=value))
            else:
                row.value = value
        if "last_results" in values:
            from services.diagnostics import record_scheduler

            # Read the previous runner result before replacing it above.
            record_scheduler(db, json.loads(values["last_results"]), previous_results)
        db.commit()
    finally:
        db.close()


def _run_once(name: str, day: date, lock_id: int, action) -> bool:
    lock_connection = database.engine.connect() if not database._is_sqlite else nullcontext(None)
    with lock_connection as connection:
        if connection is not None:
            acquired = connection.execute(
                text("SELECT pg_try_advisory_lock(:lock_id)"), {"lock_id": lock_id}
            ).scalar()
            connection.commit()
            if not acquired:
                return False
        try:
            db = database.SessionLocal()
            try:
                key = f"scheduled:{name}:last_completed"
                state = db.get(SystemSettings, key)
                if state and state.value >= day.isoformat():
                    return False
                action(day)
                completed_at = datetime.now(timezone.utc).isoformat()
                if state is None:
                    db.add(SystemSettings(key=key, value=day.isoformat()))
                else:
                    state.value = day.isoformat()
                completed_key = f"scheduled:{name}:last_completed_at"
                completed = db.get(SystemSettings, completed_key)
                if completed is None:
                    db.add(SystemSettings(key=completed_key, value=completed_at))
                else:
                    completed.value = completed_at
                db.commit()
                logger.info("Completed %s job for %s", name, day)
                return True
            finally:
                db.close()
        finally:
            if connection is not None:
                connection.execute(text("SELECT pg_advisory_unlock(:lock_id)"), {"lock_id": lock_id})
                connection.commit()


def run_due(now: datetime | None = None) -> dict[str, str]:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        raise ValueError("run_due requires a timezone-aware datetime")
    now = now.astimezone(timezone.utc)
    _record_runner_state({"last_started_at": datetime.now(timezone.utc).isoformat()})
    result = {}
    try:
        # A one-off job container never enters FastAPI lifespan. Notifications
        # decrypt user keys, so load the same shared master key before doing work.
        from scaffold.crypto import initialize_master_key

        db = database.SessionLocal()
        try:
            initialize_master_key(db)
            try:
                from scaffold.onboarding import cleanup
                from app.product_usage import cleanup as cleanup_product_usage
                cleanup(db)
                cleanup_product_usage(db)
                cleanup_stamp = db.get(SystemSettings, 'onboarding_cleanup_last_at')
                if cleanup_stamp is None:
                    db.add(SystemSettings(key='onboarding_cleanup_last_at', value=now.isoformat()))
                else:
                    cleanup_stamp.value = now.isoformat()
                db.commit()
            except Exception:
                db.rollback()
                logger.warning('onboarding_cleanup_failed')
                result['onboarding_cleanup'] = 'failed'

        finally:
            db.close()
        for name, start, lock_id, action in _JOBS:
            if now.time() < start:
                result[name] = "not_due"
                continue
            try:
                ran = _run_once(name, now.date(), lock_id, action)
                result[name] = "completed" if ran else "already_done_or_running"
            except Exception:
                logger.exception("Scheduled %s job failed", name)
                result[name] = "failed"
        try:
            from scaffold.email_announcements import dispatch

            with database.SessionLocal() as db:
                if dispatch(db):
                    result["email_announcements"] = "completed"
        except Exception:
            logger.exception("Email announcement queue could not be processed")
            result["email_announcements"] = "failed"
        # The former web sampler also bounded the error log. Keep that cleanup
        # independent of provider credentials and only on the enrolled Railway worker.
        from services import railway_metrics, error_retention
        if railway_metrics.is_worker():
            try:
                with database.SessionLocal() as db:
                    error_retention.trim(db)
                    db.commit()
            except Exception:
                logger.warning("Railway error log retention unavailable")
        # Provider access is separate from the web and cannot break daily jobs.
        try:
            with database.SessionLocal() as db:
                railway_metrics.collect(db, now)
        except Exception:
            # Do not log provider exceptions or requests (they can contain a credential).
            logger.warning("Railway metrics collection unavailable")
            try:
                with database.SessionLocal() as db:
                    railway_metrics.record_status(db, "provider_error", now)
            except Exception:
                logger.warning("Railway metrics status unavailable")
        return result
    except Exception:
        result["runner"] = "failed"
        raise
    finally:
        _record_runner_state({
            "last_finished_at": datetime.now(timezone.utc).isoformat(),
            "last_results": json.dumps(result),
        })


def main() -> int:
    logging.basicConfig(level=logging.INFO)
    statuses = run_due()
    logger.info("Scheduled job status: %s", statuses)
    if "failed" in statuses.values():
        return 1
    from services import operational_heartbeat, railway_metrics

    if railway_metrics.is_worker():
        operational_heartbeat.publish_success(os.environ, "scheduler")
    return 0


if __name__ == "__main__":
    from scaffold.railway_production import PROJECT_ID

    if os.getenv("RAILWAY_PROJECT_ID") == PROJECT_ID:
        raise SystemExit("Use the guarded production Railway scheduler entry point")
    raise SystemExit(main())
