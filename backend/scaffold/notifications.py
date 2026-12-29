"""Notification logic — daily check for today's events, send push + email per user."""
import html as _html
import hashlib
import json
from enum import Enum
import logging
import os
from collections import Counter
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import func
from sqlalchemy.orm import Session

from database import SessionLocal
from scaffold.models import User, Grant, Loan, Price, PushSubscription, EmailPreference, Sale, SystemSettings
from services.timeline_cache import get_timeline
from services.price_state import price_metadata, notification_details
from services.vesting import core_grant

logger = logging.getLogger(__name__)

VAPID_PRIVATE_KEY = os.getenv("VAPID_PRIVATE_KEY", "")

def _vapid_claims_email() -> str:
    raw = os.getenv("ADMIN_EMAIL", "")
    first = next((e.strip() for e in raw.split(";") if e.strip()), "")
    return f"mailto:{first}" if first else "mailto:admin@localhost"

NOTIFY_EVENT_TYPES = {"Vesting", "Loan Repayment", "Exercise", "Sale"}
PRICE_REMINDER = "Share Price Update"


def _user_source_data(user: User, db: Session):
    grants_db = db.query(Grant).filter(Grant.user_id == user.id).order_by(Grant.year).all()
    prices_db = db.query(Price).filter(Price.user_id == user.id).order_by(Price.effective_date).all()
    loans_db = db.query(Loan).filter(Loan.user_id == user.id).order_by(Loan.due_date).all()

    grants = [core_grant(g) for g in grants_db]

    prices = [{"date": datetime.combine(p.effective_date, datetime.min.time()), "price": p.price} for p in prices_db]

    loans = [{
        "grant_yr": ln.grant_year, "grant_type": ln.grant_type,
        "loan_type": ln.loan_type, "loan_year": ln.loan_year,
        "amount": ln.amount, "interest_rate": ln.interest_rate,
        "due": datetime.combine(ln.due_date, datetime.min.time()),
        "loan_number": ln.loan_number,
    } for ln in loans_db]

    initial_price = prices[0]["price"] if prices else 0
    return grants, prices, loans, initial_price


def get_todays_events_for_user(user: User, db: Session, today: date | None = None, advance_days: int = 0) -> list[dict]:
    today = today or date.today()
    target_date = today + timedelta(days=advance_days)
    todays = []

    grants, prices, loans, initial_price = _user_source_data(user, db)
    if grants and prices:
        timeline = get_timeline(user.id, grants, prices, loans, initial_price)
        for e in timeline:
            edate = e["date"]
            if isinstance(edate, datetime):
                edate = edate.date()
            if edate == target_date and e["event_type"] in NOTIFY_EVENT_TYPES:
                todays.append(e)

    price_rows = db.query(Price).filter(Price.user_id == user.id).order_by(Price.effective_date).all()
    applicable = next((p for p in reversed(price_rows) if p.effective_date <= target_date), None)
    if applicable:
        for event in todays:
            event.update(price_metadata(applicable, today))
    # Epic announces the new price some time after the date it applies from, so
    # nothing is sent on that date. Once the expected announcement date passes
    # with the price still an estimate, remind the user once to enter the real
    # one. Overdue estimates collapse into one reminder for the latest.
    overdue = [p for p in price_rows if p.is_estimate and p.announcement_notified_at is None
               and price_metadata(p, today)["expected_announcement_date"] <= today.isoformat()]
    if overdue:
        todays.append({"event_type": PRICE_REMINDER, "date": today,
                       "_reminder_price_ids": [p.id for p in overdue],
                       **price_metadata(overdue[-1], today)})
    current = [p for p in price_rows if p.effective_date.year == today.year]
    expected = next((p.expected_announcement_date for p in reversed(current) if p.expected_announcement_date), date(today.year, 3, 1))
    if (grants and today >= expected and user.price_reminder_year != today.year
            and not any(not price_metadata(p, today)['price_is_estimate'] for p in current)):
        reminder = next((e for e in todays if e['event_type'] == PRICE_REMINDER), None)
        if reminder is None:
            reminder = {'event_type': PRICE_REMINDER, 'date': today,
                        'price_effective_date': date(today.year, 1, 1).isoformat(),
                        'expected_announcement_date': expected.isoformat()}
            todays.append(reminder)
        reminder['_price_reminder_year'] = today.year

    sales = db.query(Sale).filter(Sale.user_id == user.id, Sale.date == target_date).all()
    for s in sales:
        todays.append({
            "event_type": "Sale",
            "date": target_date,
            "shares": s.shares,
            "price_per_share": s.price_per_share,
        })

    return todays


def build_notification_payload(
    events: list[dict], target_date: date | None = None, *, advance_notice: bool = False
) -> dict | None:
    if not events:
        return None
    counts = Counter(e["event_type"] for e in events)
    details = notification_details(events)
    details.extend(e["reminder_message"] for e in events if e.get("reminder_message"))
    if set(counts) == {"Annual Stock Summary"}:
        return {"title": "Your annual stock summary", "body": " ".join(details), "data": {"url": "/events#annual-summary"}}
    if set(counts) == {"Loan Interest Statement"}:
        return {"title": "Reconcile your loan interest", "body": " ".join(details), "data": {"url": "/settings"}}
    if set(counts) == {PRICE_REMINDER}:
        payload: dict = {"title": "Update your share price", "body": " ".join(details)}
        if target_date is not None:
            payload["data"] = {"url": "/prices#announced-price"}
        return payload
    total = sum(counts.values())
    parts = [f"{count} {etype}" for etype, count in sorted(counts.items())]
    when = "" if advance_notice else " today"
    body = f"You have {total} event{'s' if total != 1 else ''}{when}: {', '.join(parts)}"
    if details:
        body += ". " + " ".join(details)
    payload = {"title": "Upcoming Events", "body": body}
    if target_date is not None:
        url = ("/prices" if PRICE_REMINDER in counts else
               f"/events?date={target_date.isoformat()}&types={','.join(sorted(counts.keys()))}")
        payload["data"] = {"url": url}
    return payload


class PushResult(str, Enum):
    """Outcome of one push send.

    GONE is the only outcome that justifies deleting a subscription. Treating
    every failure as GONE meant a single timeout, a 500 from the push service,
    or a missing VAPID key silently unsubscribed the device for good — and in
    the missing-key case, every device of every user in one pass.
    """

    SENT = "sent"
    FAILED = "failed"   # retain subscription but stop for today
    RETRY = "retry"
    GONE = "gone"       # the push service says this subscription no longer exists


def _retryable_http(status: int) -> bool:
    return status in (408, 429) or 500 <= status < 600


def _retryable_delivery(exc: Exception) -> bool:
    from smtplib import SMTPRecipientsRefused, SMTPResponseException, SMTPServerDisconnected

    import httpx
    import requests

    if isinstance(exc, httpx.HTTPStatusError):
        return _retryable_http(exc.response.status_code)
    if isinstance(exc, SMTPRecipientsRefused):
        return any(400 <= code < 500 for code, _ in exc.recipients.values())
    if isinstance(exc, SMTPResponseException):
        return 400 <= exc.smtp_code < 500
    return isinstance(exc, (TimeoutError, ConnectionError, SMTPServerDisconnected,
                            httpx.TimeoutException, httpx.NetworkError,
                            requests.Timeout, requests.ConnectionError))


def send_push(subscription: PushSubscription, payload: dict) -> PushResult:
    if not VAPID_PRIVATE_KEY:
        logger.warning("VAPID_PRIVATE_KEY not set, skipping push")
        return PushResult.FAILED
    # Re-checked here and not only at subscribe time: DNS moves. A host that
    # was public when the subscription was stored can point at loopback or the
    # metadata service months later, and subscriptions are long-lived.
    from scaffold.push_endpoints import is_sendable
    if not is_sendable(subscription.endpoint):
        logger.warning("Refusing to send push to a non-public endpoint")
        return PushResult.FAILED
    try:
        from pywebpush import webpush, WebPushException
        from scaffold.push_transport import push_session

        # requests follows redirects by default, and a 3xx target is a URL
        # nothing ever validated — a push service answering
        # "302 Location: http://169.254.169.254/" would otherwise walk the
        # request straight past every check above. The session refuses to
        # follow one and re-validates each URL on its way out.
        with push_session() as session:
            webpush(
                subscription_info={
                    "endpoint": subscription.endpoint,
                    "keys": {"p256dh": subscription.p256dh, "auth": subscription.auth},
                },
                data=json.dumps(payload),
                vapid_private_key=VAPID_PRIVATE_KEY,
                vapid_claims={"sub": _vapid_claims_email()},
                ttl=86400,
                timeout=10,
                requests_session=session,
            )
        return PushResult.SENT
    except WebPushException as e:
        status = getattr(e.response, "status_code", None)
        if status in (404, 410):
            return PushResult.GONE
        if status is not None and 300 <= int(status) < 400:
            # Not followed, and not GONE either: a redirect says nothing about
            # whether the device is still registered.
            logger.warning(
                "Push service answered %s with a redirect; not following it", status
            )
            return PushResult.FAILED
        logger.exception("Failed to send push notification (status=%s)", status)
        if status is not None and _retryable_http(status):
            return PushResult.RETRY
        return PushResult.FAILED
    except Exception as exc:
        logger.exception("Failed to send push notification")
        return PushResult.RETRY if _retryable_delivery(exc) else PushResult.FAILED


def _already_notified_today(user: User, today: date) -> bool:
    """Check if we already sent notifications to this user today."""
    if not user.last_notified_at:
        return False
    return user.last_notified_at.date() >= today


def send_daily_notifications(today: date | None = None, *, extra_events=None) -> bool:
    """Check all users and send push + email notifications as appropriate.

    Return False when the scheduler should retry undelivered personal events.
    Uses last_notified_at to ensure at most one notification batch per user per day.
    In multi-replica deployments, uses a PostgreSQL advisory lock so only one
    replica runs this job per firing.
    """
    today = today or date.today()
    db = SessionLocal()
    try:
        import database as _db_module
        from sqlalchemy import text as _text
        if not _db_module._is_sqlite:
            lock_acquired = db.execute(_text("SELECT pg_try_advisory_xact_lock(111111111)")).scalar()
            if not lock_acquired:
                return False  # another replica is running this job

        # Only retry the channels that had a temporary failure. Do not
        # replay permanent rejections alongside a pending channel.
        retry_key = "scheduled:notifications:pending"
        state = db.get(SystemSettings, retry_key)
        saved = json.loads(state.value) if state else {}
        pending = saved.get("accounts") if saved.get("day") == today.isoformat() else None
        retry = {}

        # Get all users who have push subscriptions OR email notifications enabled
        push_user_ids = {row[0] for row in db.query(PushSubscription.user_id).distinct().all()}
        email_user_ids = {row[0] for row in db.query(EmailPreference.user_id).filter(EmailPreference.enabled == 1).all()}
        all_user_ids = push_user_ids | email_user_ids

        if pending is not None:
            all_user_ids.intersection_update(int(uid) for uid in pending)
        if not all_user_ids:
            if state is not None:
                db.delete(state)
                db.commit()
            return True

        users = db.query(User).filter(User.id.in_(all_user_ids), User.is_synthetic.is_(False)).all()

        # Build a map of user_id → advance_days preference
        all_prefs = {p.user_id: (p.advance_days or 0) for p in db.query(EmailPreference).filter(EmailPreference.user_id.in_(all_user_ids)).all()}

        from scaffold.crypto import encryption_enabled, decrypt_user_key, set_current_key

        delivered_announcements = set()
        for user in users:
            if _already_notified_today(user, today):
                continue

            # This job runs outside any request, so EncryptionMiddleware has not
            # put a key in context. Without this the user's own grants and prices
            # read back as zeros and everyone gets a notification computed from
            # nothing — the shared-data loop below already did this per owner.
            if encryption_enabled() and user.encrypted_key:
                set_current_key(decrypt_user_key(user.encrypted_key))
            else:
                set_current_key(None)

            advance_days = all_prefs.get(user.id, 0)
            target_date = today + timedelta(days=advance_days)
            events = get_todays_events_for_user(user, db, today, advance_days=advance_days)
            if extra_events is not None:
                events.extend(extra_events(user, db, today))
            if not events:
                continue

            # Push notifications
            announcement_sent = False
            channels = pending[str(user.id)] if pending is not None else None
            failed = []
            if user.id in push_user_ids:
                payload = build_notification_payload(
                    events, target_date=target_date, advance_notice=advance_days > 0
                )
                if payload:
                    subs = db.query(PushSubscription).filter(PushSubscription.user_id == user.id).all()
                    for sub in subs:
                        if channels is not None and sub.id not in channels:
                            continue
                        result = send_push(sub, payload)
                        announcement_sent |= result is PushResult.SENT
                        if result is PushResult.RETRY:
                            failed.append(sub.id)
                        if result is PushResult.GONE:
                            db.delete(sub)

            # Email notifications
            if user.id in email_user_ids and (channels is None or "email" in channels):
                from scaffold.email_sender import build_event_email, send_email, email_configured
                if email_configured():
                    subject, text, html, hdrs = build_event_email(
                        events, recipient_email=user.email, advance_notice=advance_days > 0
                    )
                    try:
                        sent = bool(send_email(user.email, subject, text, html, headers=hdrs))
                    except Exception as exc:
                        if _retryable_delivery(exc):
                            failed.append("email")
                        # Keep processing other accounts and commit their delivery markers.
                        logger.warning("Daily event email delivery failed")
                        sent = False
                    announcement_sent |= sent

            if announcement_sent:
                for event in events:
                    if "_annual_summary_year" in event:
                        user.annual_summary_year = event["_annual_summary_year"]
                    if "_statement_reminder_year" in event:
                        user.statement_reminder_year = event["_statement_reminder_year"]
                    if "_price_reminder_year" in event:
                        user.price_reminder_year = event["_price_reminder_year"]
                delivered_announcements.update(pid for e in events
                                               for pid in e.get("_reminder_price_ids", ()))
                user.last_notified_at = datetime.combine(today, datetime.now(timezone.utc).timetz())
            elif failed:
                retry[str(user.id)] = failed

        # ── Shared-data notifications ──────────────────────────────────────
        # Viewers who have accepted invitations with notify_enabled get notified
        # about events in the inviter's data.
        # Shared summaries are a separate best-effort batch. A personal
        # delivery retry must not resend them to every viewer.
        run_shared = pending is None
        try:
            from scaffold.models import Invitation

            accepted_invs = db.query(Invitation).filter(
                Invitation.status == "accepted",
                Invitation.notify_enabled == 1,
                Invitation.invitee_id.isnot(None),
            ).all() if run_shared else []

            # Group by viewer (invitee_id)
            viewer_events: dict[int, list[dict]] = {}
            for inv in accepted_invs:
                viewer_id = inv.invitee_id
                if viewer_id not in all_user_ids:
                    continue  # viewer has no notification prefs

                owner = db.get(User, inv.inviter_id)
                if not owner:
                    continue

                # Switch encryption context to owner
                if encryption_enabled() and owner.encrypted_key:
                    set_current_key(decrypt_user_key(owner.encrypted_key))
                else:
                    set_current_key(None)

                viewer_advance = all_prefs.get(viewer_id, 0)
                shared_events = [event for event in get_todays_events_for_user(
                    owner, db, today, advance_days=viewer_advance)
                    if event["event_type"] != PRICE_REMINDER]
                if shared_events:
                    owner_name = owner.name or owner.email
                    if viewer_id not in viewer_events:
                        viewer_events[viewer_id] = []
                    for ev in shared_events:
                        ev["_shared_owner"] = owner_name
                    viewer_events[viewer_id].extend(shared_events)

            # Build a map of viewer_id → list of invitation_ids (for deep linking)
            viewer_invitations: dict[int, list[int]] = {}
            for inv in accepted_invs:
                if inv.invitee_id in viewer_events:
                    viewer_invitations.setdefault(inv.invitee_id, []).append(inv.id)

            for viewer_id, shared_evts in viewer_events.items():
                viewer = db.get(User, viewer_id)
                if not viewer:
                    continue

                owners = sorted(set(e.get("_shared_owner", "") for e in shared_evts))
                counts = Counter(e["event_type"] for e in shared_evts)
                total = sum(counts.values())
                parts = [f"{count} {etype}" for etype, count in sorted(counts.items())]
                owner_str = ', '.join(owners)
                when = "" if all_prefs.get(viewer_id, 0) > 0 else " today"
                body = f"{owner_str}: {total} event{'s' if total != 1 else ''}{when} — {', '.join(parts)}"
                details = notification_details(shared_evts)
                if details:
                    body += ". " + " ".join(details)
                payload: dict = {"title": "Shared Data Events", "body": body}

                # Deep link: single owner → dashboard (where account switcher shows them)
                payload["data"] = {"url": "/"}

                if viewer_id in push_user_ids:
                    subs = db.query(PushSubscription).filter(PushSubscription.user_id == viewer_id).all()
                    for sub in subs:
                        result = send_push(sub, payload)
                        if result is PushResult.GONE:
                            db.delete(sub)

                if viewer_id in email_user_ids:
                    from scaffold.email_sender import send_email, email_configured
                    try:
                        if email_configured():
                            send_email(viewer.email, f"Epic Stocks: {owner_str} has events{when}", body)
                    except Exception:
                        logger.warning("Shared summary email delivery failed")
        except Exception:
            logger.exception("Error sending shared-data notifications")

        if retry:
            if state is None:
                state = SystemSettings(key=retry_key)
                db.add(state)
            state.value = json.dumps({"day": today.isoformat(), "accounts": retry})
        elif state is not None:
            db.delete(state)
        if delivered_announcements:
            db.query(Price).filter(Price.id.in_(delivered_announcements)).update(
                {Price.announcement_notified_at: datetime.now(timezone.utc)}, synchronize_session=False)
        db.commit()
        return not retry
    except Exception:
        logger.exception("Error in daily notification check")
        raise
    finally:
        # This job hops between users' keys; never leave one in the contextvar.
        try:
            from scaffold.crypto import set_current_key as _clear_key
            _clear_key(None)
        except Exception:
            pass
        db.close()


def _send_admin_notice(admin_emails: set[str], subject: str, text: str, html: str):
    from scaffold.email_sender import send_email

    failures = 0
    for admin_email in sorted(admin_emails):
        try:
            sent = send_email(admin_email, subject, text, html)
        except Exception:
            sent = False
        if not sent:
            failures += 1
    if failures:
        logger.warning("Best-effort admin notice delivery failed for %d recipient(s)", failures)


def send_admin_new_user_notification(user: User):
    """Notify admins when a new user signs up. Called from auth_router."""
    from scaffold.auth import get_admin_emails
    from scaffold.email_sender import email_configured
    if not email_configured():
        return

    admin_emails = get_admin_emails()
    if not admin_emails:
        return

    safe_email = _html.escape(user.email)
    safe_name = _html.escape(user.name or "N/A")
    subject = f"Epic Stocks: New user signup — {user.email}"
    text = f"New user registered:\n\nName: {user.name or 'N/A'}\nEmail: {user.email}\n"
    html = f"""<div style="font-family: sans-serif; max-width: 480px;">
  <h2 style="color: #4472C4;">Epic Stocks — New User</h2>
  <p>A new user has registered:</p>
  <table style="border-collapse: collapse;">
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Name</td><td>{safe_name}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Email</td><td>{safe_email}</td></tr>
  </table>
</div>"""

    _send_admin_notice(admin_emails, subject, text, html)


def send_admin_milestone_notification(total_users: int):
    """Notify admins when user count hits a milestone (10, 25, 50, 100, 250, ...)."""
    from scaffold.auth import get_admin_emails
    from scaffold.email_sender import email_configured
    if not email_configured():
        return

    admin_emails = get_admin_emails()
    if not admin_emails:
        return

    subject = f"Epic Stocks: Milestone — {total_users} users!"
    text = f"Congratulations! Your Epic Stocks instance now has {total_users} registered users."
    html = f"""<div style="font-family: sans-serif; max-width: 480px;">
  <h2 style="color: #4472C4;">Epic Stocks — Milestone</h2>
  <p>Your instance now has <strong>{total_users}</strong> registered users!</p>
</div>"""

    _send_admin_notice(admin_emails, subject, text, html)


MILESTONES = {10, 25, 50, 100, 250, 500, 1000}


def check_user_milestone(db: Session):
    """Check if total user count just hit a milestone."""
    total = db.query(func.count(User.id)).filter(User.is_synthetic.is_(False)).scalar()
    if total in MILESTONES:
        send_admin_milestone_notification(total)


def send_admin_daily_digest(today: date | None = None):
    """Send a daily system health digest to admins.

    The scheduler holds the digest lock on a dedicated connection across
    recipient commits. A pooled session cannot retain that lock across commits.
    """
    from scaffold.auth import get_admin_emails
    from scaffold.email_sender import send_email, email_configured
    from datetime import timedelta

    if not email_configured():
        return

    admin_emails = get_admin_emails()
    if not admin_emails:
        return

    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc)
        yesterday = now - timedelta(days=1)

        total_users = db.query(func.count(User.id)).filter(User.is_synthetic.is_(False)).scalar()
        new_signups = db.query(func.count(User.id)).filter(User.is_synthetic.is_(False)).filter(User.created_at >= yesterday).scalar()
        active_24h = db.query(func.count(User.id)).filter(User.is_synthetic.is_(False)).filter(User.last_login >= yesterday).scalar()
        total_grants = db.query(func.count(Grant.id)).scalar()
        total_loans = db.query(func.count(Loan.id)).scalar()
        total_prices = db.query(func.count(Price.id)).scalar()
        from scaffold.models import UserReport
        open_reports = db.query(func.count(UserReport.id)).filter(UserReport.status == "new").scalar() or 0

        subject = f"Epic Stocks: Daily digest — {total_users} users"
        text = (
            f"Daily System Digest\n\n"
            f"Total users: {total_users}\n"
            f"New signups (24h): {new_signups}\n"
            f"Active users (24h): {active_24h}\n"
            f"Total grants: {total_grants}\n"
            f"Total loans: {total_loans}\n"
            f"Total prices: {total_prices}\n"
            f"Open problem reports: {open_reports}\n"
        )
        html = f"""<div style="font-family: sans-serif; max-width: 480px;">
  <h2 style="color: #4472C4;">Epic Stocks — Daily Digest</h2>
  <table style="border-collapse: collapse;">
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Total users</td><td>{total_users}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">New signups (24h)</td><td>{new_signups}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Active users (24h)</td><td>{active_24h}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Total grants</td><td>{total_grants}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Total loans</td><td>{total_loans}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Total prices</td><td>{total_prices}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; font-weight: bold;">Open problem reports</td><td>{open_reports}</td></tr>
  </table>
</div>"""

        day = today or now.date()
        failures = 0
        for admin_email in sorted(admin_emails):
            # A partial provider failure should retry only the recipients who
            # have not had a successful send recorded for this UTC day.
            recipient = hashlib.sha256(admin_email.strip().lower().encode()).hexdigest()
            key = f"scheduled:admin_digest:recipient:{recipient}:last_completed"
            state = db.get(SystemSettings, key)
            if state and state.value >= day.isoformat():
                continue
            try:
                sent = send_email(admin_email, subject, text, html)
            except Exception:
                sent = False
            if not sent:
                failures += 1
                continue
            if state is None:
                db.add(SystemSettings(key=key, value=day.isoformat()))
            else:
                state.value = day.isoformat()
            db.commit()
        if failures:
            raise RuntimeError(f"Admin digest email delivery failed for {failures} recipient(s)")
    finally:
        db.close()
