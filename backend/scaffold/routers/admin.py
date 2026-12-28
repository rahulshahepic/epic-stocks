import json
import logging
import os
from services.deployment_identity import deployed_build
from services.railway_ledger import is_railway_web
from services import railway_metrics
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from pydantic import BaseModel, Field
from sqlalchemy import func, text
from sqlalchemy.orm import Session
from datetime import datetime, timedelta, timezone

from database import get_db
from scaffold.models import User, Grant, Loan, Price, PushSubscription, BlockedEmail, ErrorLog, UserReport, EmailPreference, SystemMetric, SystemSettings, TipAcceptance, Invitation, InvitationOptOut, InviteSendingBlock
from scaffold.auth import get_admin_user, get_admin_emails
from scaffold.client_ip import UNKNOWN
from scaffold import email_settings, sensitive_reports
from scaffold.maintenance import is_maintenance_active, set_maintenance
from scaffold.epic_mode import is_epic_mode, set_epic_mode

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/admin", tags=["admin"])

_TEST_NOTIFY_LIMIT = 5

# Fixed advisory lock key for key rotation (PostgreSQL transaction-level lock).
_ROTATION_LOCK_KEY = 1234567890


class AdminStats(BaseModel):
    total_users: int
    active_users_30d: int
    total_grants: int
    total_loans: int
    total_prices: int
    db_size_bytes: int
    cpu_percent: float | None = None
    ram_used_mb: float | None = None
    ram_total_mb: float | None = None
    new_reports: int = 0
    hosting: str = "vps"


class ScheduledJobStatus(BaseModel):
    name: str
    due_utc: str
    last_completed_day: str | None
    last_completed_at: str | None
    last_result: str | None


class DeploymentStatus(BaseModel):
    build: str | None
    environment: str
    state: str
    last_started_at: str | None
    last_checked_at: str | None
    jobs: list[ScheduledJobStatus]


@router.get("/deployment-status", response_model=DeploymentStatus)
def deployment_status(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    keys = ["scheduled:runner:last_started_at", "scheduled:runner:last_finished_at",
            "scheduled:runner:last_results"]
    job_times = (("maintenance", "03:00"), ("notifications", "07:00"),
                 ("admin_digest", "07:00"))
    for name, _ in job_times:
        keys.extend((f"scheduled:{name}:last_completed", f"scheduled:{name}:last_completed_at"))
    values = {row.key: row.value for row in db.query(SystemSettings).filter(SystemSettings.key.in_(keys))}
    started = values.get("scheduled:runner:last_started_at")
    checked = values.get("scheduled:runner:last_finished_at")
    try:
        results = json.loads(values.get("scheduled:runner:last_results", "{}"))
        if not isinstance(results, dict):
            results = {}
    except (ValueError, TypeError):
        results = {}

    jobs = [ScheduledJobStatus(
        name=name, due_utc=due, last_completed_day=values.get(f"scheduled:{name}:last_completed"),
        last_completed_at=values.get(f"scheduled:{name}:last_completed_at"),
        last_result=results.get(name),
    ) for name, due in job_times]
    try:
        checked_at = datetime.fromisoformat(checked) if checked else None
        if checked_at is not None and checked_at.tzinfo is None:
            checked_at = checked_at.replace(tzinfo=timezone.utc)
    except ValueError:
        checked_at = None
    try:
        started_at = datetime.fromisoformat(started) if started else None
        if started_at is not None and started_at.tzinfo is None:
            started_at = started_at.replace(tzinfo=timezone.utc)
    except ValueError:
        started_at = None

    running = started_at is not None and (checked_at is None or started_at > checked_at)
    if running and now - started_at < timedelta(minutes=25):
        state = "running"
    elif checked_at is None or not timedelta(0) <= now - checked_at <= timedelta(minutes=35):
        state = "stale"
    elif "failed" in results.values():
        state = "failed"
    elif any(now.strftime("%H:%M") >= job.due_utc
             and job.last_completed_day != now.date().isoformat() for job in jobs):
        state = "pending"
    else:
        state = "healthy"

    return DeploymentStatus(
        build=deployed_build(),
        environment=os.getenv("APP_ENV", "production"),
        state=state,
        last_started_at=started,
        last_checked_at=checked,
        jobs=jobs,
    )


class UserSummary(BaseModel):
    id: int
    email: str
    name: str | None
    is_admin: bool
    is_content_admin: bool
    created_at: str
    last_login: str | None
    grant_count: int
    loan_count: int
    price_count: int


class BlockEmailRequest(BaseModel):
    email: str
    reason: str = ""


class BlockedEmailOut(BaseModel):
    id: int
    email: str
    reason: str | None
    blocked_at: str


@router.get("/stats", response_model=AdminStats)
def admin_stats(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    cutoff = datetime.now(timezone.utc) - timedelta(days=30)
    total_users = db.query(func.count(User.id)).filter(User.is_synthetic.is_(False)).scalar()
    active_users = db.query(func.count(User.id)).filter(User.is_synthetic.is_(False)).filter(User.last_login >= cutoff).scalar()
    total_grants = db.query(func.count(Grant.id)).scalar()
    total_loans = db.query(func.count(Loan.id)).scalar()
    total_prices = db.query(func.count(Price.id)).scalar()
    new_reports = db.query(func.count(UserReport.id)).filter(UserReport.status == "new").scalar() or 0

    import database as _db_module
    if _db_module._is_sqlite:
        db_path = os.path.join(os.path.dirname(__file__), "..", "data", "vesting.db")
        try:
            db_size = os.path.getsize(db_path)
        except OSError:
            db_size = 0
    else:
        from sqlalchemy import text
        try:
            db_size = db.execute(text("SELECT pg_database_size(current_database())")).scalar() or 0
        except Exception:
            db_size = 0

    railway = is_railway_web()
    latest = None if railway else db.query(SystemMetric).order_by(SystemMetric.timestamp.desc()).first()

    return AdminStats(
        total_users=total_users,
        active_users_30d=active_users,
        total_grants=total_grants,
        total_loans=total_loans,
        total_prices=total_prices,
        new_reports=new_reports,
        hosting="railway" if railway else "vps",
        db_size_bytes=db_size,
        cpu_percent=latest.cpu_percent if latest else None,
        ram_used_mb=latest.ram_used_mb if latest else None,
        ram_total_mb=latest.ram_total_mb if latest else None,
    )


class TrialFunnelQuality(BaseModel):
    import_starts: int = 0
    valid_uploads: int = 0
    source_checks_passed: int = 0
    format_rejections: int = 0
    processing_le_5s: int = 0
    processing_gt_5s: int = 0


class TrialFunnelDay(TrialFunnelQuality):
    day: str
    previews: int
    save_clicked: int
    signups_from_trial: int


class TrialFunnelReport(TrialFunnelQuality):
    days: list[TrialFunnelDay]
    previews: int
    save_clicked: int
    signups_from_trial: int
    conversion_rate: float | None = None
    activation: dict | None = None


@router.get("/trial-funnel", response_model=TrialFunnelReport)
def trial_funnel(days: int = 30, admin: User = Depends(get_admin_user),
                 db: Session = Depends(get_db)):
    """How the no-account preview at /try converts into accounts.

    Anonymous daily totals — the underlying table holds three integers per day
    and nothing that identifies a visitor.
    """
    from scaffold.models import TrialDailyStat
    from scaffold.onboarding import report as activation_report

    days = max(1, min(days, 365))
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).date()
    rows = (db.query(TrialDailyStat)
            .filter(TrialDailyStat.day >= cutoff)
            .order_by(TrialDailyStat.day.desc())
            .all())

    previews = sum(r.previews for r in rows)
    return TrialFunnelReport(
        activation=activation_report(db, min(180, days)),
        days=[TrialFunnelDay(day=r.day.isoformat(), previews=r.previews,
                             save_clicked=r.save_clicked,
                             signups_from_trial=r.signups_from_trial,
                             **{k: getattr(r, k) for k in TrialFunnelQuality.model_fields}) for r in rows],
        **{k: sum(getattr(r, k) for r in rows) for k in TrialFunnelQuality.model_fields},
        previews=previews,
        save_clicked=sum(r.save_clicked for r in rows),
        signups_from_trial=sum(r.signups_from_trial for r in rows),
        conversion_rate=(sum(r.signups_from_trial for r in rows) / previews) if previews else None,
    )


class UserListResponse(BaseModel):
    users: list[UserSummary]
    total: int


@router.get("/users", response_model=UserListResponse)
def admin_users(
    q: str = "",
    limit: int = 10,
    offset: int = 0,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
):
    admin_emails = get_admin_emails()
    query = db.query(User).filter(User.is_synthetic.is_(False))
    if q:
        query = query.filter(User.email.ilike(f"%{q}%") | User.name.ilike(f"%{q}%"))
    total = query.count()
    # Sort by last_login descending, nulls last
    users = query.order_by(User.last_login.desc().nullslast()).offset(offset).limit(limit).all()
    result = []
    for u in users:
        gc = db.query(func.count(Grant.id)).filter(Grant.user_id == u.id).scalar()
        lc = db.query(func.count(Loan.id)).filter(Loan.user_id == u.id).scalar()
        pc = db.query(func.count(Price.id)).filter(Price.user_id == u.id).scalar()
        result.append(UserSummary(
            id=u.id, email=u.email, name=u.name,
            is_admin=u.email.lower() in admin_emails,
            is_content_admin=bool(u.is_content_admin),
            created_at=u.created_at.isoformat() if u.created_at else "",
            last_login=u.last_login.isoformat() if u.last_login else None,
            grant_count=gc, loan_count=lc, price_count=pc,
        ))
    return UserListResponse(users=result, total=total)


@router.post("/users/{user_id}/content-admin", status_code=204)
def admin_grant_content_admin(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _admin_action(lambda a: a.set_content_admin(db, _browser(admin), user_id, True))


@router.delete("/users/{user_id}/content-admin", status_code=204)
def admin_revoke_content_admin(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _admin_action(lambda a: a.set_content_admin(db, _browser(admin), user_id, False))


@router.delete("/users/{user_id}", status_code=204)
def admin_delete_user(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    if is_maintenance_active():
        raise HTTPException(status_code=503, detail="Cannot delete users during maintenance")
    if user_id == admin.id:
        raise HTTPException(status_code=400, detail="Cannot delete yourself")
    exists = db.query(User.id).filter(User.id == user_id).scalar()
    if not exists:
        raise HTTPException(status_code=404, detail="User not found")
    email = db.query(User.email).filter(User.id == user_id).scalar()
    if email and email.lower() in get_admin_emails():
        raise HTTPException(status_code=400, detail="Cannot delete an admin user")
    from scaffold.user_deletion import delete_user
    delete_user(db, user_id)
    db.commit()


@router.get("/blocked", response_model=list[BlockedEmailOut])
def list_blocked(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    entries = db.query(BlockedEmail).order_by(BlockedEmail.blocked_at.desc()).all()
    return [BlockedEmailOut(
        id=e.id, email=e.email, reason=e.reason,
        blocked_at=e.blocked_at.isoformat() if e.blocked_at else "",
    ) for e in entries]


@router.post("/blocked", response_model=BlockedEmailOut, status_code=201)
def block_email(body: BlockEmailRequest, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    from scaffold.oauth import admin_actions
    email = body.email.strip().lower()
    if not email:
        raise HTTPException(status_code=400, detail="Email required")
    if db.query(BlockedEmail).filter(BlockedEmail.email == email).first():
        raise HTTPException(status_code=409, detail="Email already blocked")
    try:
        entry = admin_actions.block_email(db, _browser(admin), email, body.reason)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return BlockedEmailOut(
        id=entry.id, email=entry.email, reason=entry.reason,
        blocked_at=entry.blocked_at.isoformat() if entry.blocked_at else "",
    )


@router.delete("/blocked/{block_id}", status_code=204)
def unblock_email(block_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _admin_action(lambda a: a.unblock_email(db, _browser(admin), block_id))


class ErrorLogOut(BaseModel):
    id: int
    timestamp: str
    method: str | None
    path: str | None
    error_type: str | None
    error_message: str | None
    traceback: str | None
    user_id: int | None
    resolved_at: str | None = None
    resolved_by: str | None = None
    resolved_note: str | None = None


class ErrorResolveRequest(BaseModel):
    resolved: bool = True
    note: str | None = Field(None, max_length=300)


@router.get("/errors", response_model=list[ErrorLogOut])
def admin_errors(
    limit: int = 50,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
):
    entries = db.query(ErrorLog).order_by(ErrorLog.timestamp.desc()).limit(limit).all()
    return [ErrorLogOut(
        id=e.id,
        timestamp=e.timestamp.isoformat() if e.timestamp else "",
        method=e.method,
        path=e.path,
        error_type=e.error_type,
        error_message=e.error_message,
        traceback=e.traceback,
        user_id=e.user_id,
        resolved_at=e.resolved_at.isoformat() if e.resolved_at else None,
        resolved_by=e.resolved_by,
        resolved_note=e.resolved_note,
    ) for e in entries]


@router.patch("/errors/{error_id}", status_code=204)
def resolve_error(error_id: int, body: ErrorResolveRequest, admin: User = Depends(get_admin_user),
                  db: Session = Depends(get_db)):
    """Mark one error resolved (or reopen it). The row and traceback are kept."""
    _admin_action(lambda a: a.set_errors_resolved(db, _browser(admin), error_ids=[error_id],
                                                  resolved=body.resolved, note=body.note))


@router.delete("/errors", status_code=204)
def clear_errors(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    db.query(ErrorLog).delete()
    db.commit()


class UserReportOut(BaseModel):
    id: int
    timestamp: str
    message: str
    path: str | None
    source: str
    error_ref: str | None
    error_message: str | None
    include_details: bool
    user_id: int | None
    email: str | None
    user_agent: str | None
    app_version: str | None
    client_log: str | None
    status: str
    has_sensitive_material: bool = False
    # Traceback of the server exception this report points at, when it carries a
    # ref that still matches a row in error_logs.
    error_traceback: str | None = None


class ReportStatusUpdate(BaseModel):
    status: str


@router.get("/reports", response_model=list[UserReportOut])
def admin_reports(
    limit: int = 50,
    status: str | None = None,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
    offset: int = 0,
):
    q = db.query(UserReport)
    if status:
        q = q.filter(UserReport.status == status)
    entries = q.order_by(UserReport.timestamp.desc(), UserReport.id.desc()).offset(max(0, offset)).limit(max(1, min(limit, 50))).all()
    sensitive = sensitive_reports.available_ids(db, [entry.id for entry in entries])

    refs = {e.error_ref for e in entries if e.error_ref}
    tracebacks: dict[str, str] = {}
    if refs:
        for log in db.query(ErrorLog).filter(ErrorLog.error_ref.in_(refs)).all():
            if log.error_ref and log.error_ref not in tracebacks:
                tracebacks[log.error_ref] = log.traceback or ""

    return [UserReportOut(
        id=e.id,
        timestamp=e.timestamp.isoformat() if e.timestamp else "",
        message=e.message,
        path=e.path,
        source=e.source,
        error_ref=e.error_ref,
        error_message=e.error_message,
        include_details=bool(e.include_details),
        user_id=e.user_id,
        email=e.email,
        user_agent=e.user_agent,
        app_version=e.app_version,
        client_log=e.client_log,
        status=e.status,
        has_sensitive_material=e.id in sensitive,
        error_traceback=tracebacks.get(e.error_ref) if e.error_ref else None,
    ) for e in entries]


@router.patch("/reports/{report_id}", status_code=204)
def update_report_status(
    report_id: int,
    body: ReportStatusUpdate,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
):
    from scaffold.oauth import admin_actions

    if body.status not in ("new", "resolved"):
        raise HTTPException(status_code=400, detail="Invalid status")
    try:
        admin_actions.set_report_status(db, _browser(admin), report_id, body.status)
    except admin_actions.NotFound:
        raise HTTPException(status_code=404, detail="Report not found") from None


@router.delete("/reports/{report_id}", status_code=204)
def delete_report(report_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    entry = db.get(UserReport, report_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Report not found")
    if sensitive_reports.has_material(db, report_id):
        raise HTTPException(409, "Delete the report's sensitive material first")
    db.delete(entry)
    db.commit()


_PRIVATE_REPORT_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


def _private_report_call(action):
    try:
        return action()
    except sensitive_reports.Missing as exc:
        raise HTTPException(404, str(exc), headers=_PRIVATE_REPORT_HEADERS) from None
    except sensitive_reports.Unavailable as exc:
        raise HTTPException(422, str(exc), headers=_PRIVATE_REPORT_HEADERS) from None


@router.get("/reports/{report_id}/sensitive")
def inspect_sensitive_report(report_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    result = _private_report_call(lambda: sensitive_reports.inspect(db, _browser(admin), report_id))
    return JSONResponse(result, headers=_PRIVATE_REPORT_HEADERS)


@router.get("/reports/{report_id}/sensitive/documents/{document_id}")
def retrieve_report_document(
    report_id: int, document_id: int, as_text: bool = False,
    admin: User = Depends(get_admin_user), db: Session = Depends(get_db),
):
    from urllib.parse import quote

    metadata, content = _private_report_call(
        lambda: sensitive_reports.document(db, _browser(admin), report_id, document_id, as_text=as_text),
    )
    if as_text:
        return JSONResponse({"text": content[:120_000], "truncated": len(content) > 120_000},
                            headers=_PRIVATE_REPORT_HEADERS)
    headers = {**_PRIVATE_REPORT_HEADERS,
               "Content-Disposition": f"attachment; filename*=UTF-8''{quote(metadata['name'], safe='')}"}
    return Response(content, media_type="application/octet-stream", headers=headers)


@router.delete("/reports/{report_id}/sensitive", status_code=204)
def purge_sensitive_report(report_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _private_report_call(lambda: sensitive_reports.purge(db, _browser(admin), report_id))
    return Response(status_code=204, headers=_PRIVATE_REPORT_HEADERS)


class SystemMetricPoint(BaseModel):
    timestamp: str
    cpu_percent: float
    ram_used_mb: float
    ram_total_mb: float
    db_size_bytes: int
    error_log_count: int
    cache_l1_hits: int | None = None
    cache_l2_hits: int | None = None
    cache_misses: int | None = None
    cache_l2_key_count: int | None = None


@router.get("/metrics", response_model=list[SystemMetricPoint])
def admin_metrics(
    hours: int = 72,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
):
    if is_railway_web():
        return []  # Never present imported VPS samples as Railway telemetry.
    cutoff = datetime.now(timezone.utc) - timedelta(hours=max(1, min(hours, 720)))
    rows = (
        db.query(SystemMetric)
        .filter(SystemMetric.timestamp >= cutoff)
        .order_by(SystemMetric.timestamp)
        .all()
    )
    return [
        SystemMetricPoint(
            timestamp=r.timestamp.isoformat(),
            cpu_percent=r.cpu_percent,
            ram_used_mb=r.ram_used_mb,
            ram_total_mb=r.ram_total_mb,
            db_size_bytes=r.db_size_bytes,
            error_log_count=r.error_log_count,
            cache_l1_hits=r.cache_l1_hits,
            cache_l2_hits=r.cache_l2_hits,
            cache_misses=r.cache_misses,
            cache_l2_key_count=r.cache_l2_key_count,
        )
        for r in rows
    ]


@router.get("/railway-metrics")
def admin_railway_metrics(hours: int = 72, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    if not is_railway_web():
        raise HTTPException(404, "Railway metrics do not apply to this deployment")
    from services.railway_metrics_auth import pairing_view
    return {**railway_metrics.read(db, hours), "pairing": pairing_view(db)}


class DbTableInfo(BaseModel):
    table_name: str
    size_bytes: int
    row_estimate: int


@router.get("/db-tables", response_model=list[DbTableInfo])
def admin_db_tables(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    import database as _db_module
    if _db_module._is_sqlite:
        return []
    try:
        rows = db.execute(text("""
            SELECT
                t.tablename AS table_name,
                pg_total_relation_size(quote_ident(t.schemaname) || '.' || quote_ident(t.tablename)) AS size_bytes,
                COALESCE(s.n_live_tup, GREATEST(c.reltuples::bigint, 0)) AS row_estimate
            FROM pg_tables t
            LEFT JOIN pg_class c ON c.relname = t.tablename
                AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = t.schemaname)
            LEFT JOIN pg_stat_user_tables s ON s.relname = t.tablename
                AND s.schemaname = t.schemaname
            WHERE t.schemaname = 'public'
            ORDER BY size_bytes DESC
        """)).fetchall()
        return [
            DbTableInfo(table_name=r.table_name, size_bytes=r.size_bytes, row_estimate=r.row_estimate)
            for r in rows
        ]
    except Exception:
        logger.exception("Database table catalog read failed")
        raise HTTPException(503, "Database table breakdown unavailable") from None


class TestNotifyRequest(BaseModel):
    user_id: int
    title: str
    body: str


class TestNotifyResult(BaseModel):
    push_sent: int
    push_failed: int
    email_sent: bool
    email_skipped_reason: str | None = None


_TEST_NOTIFY_TARGET_LIMIT = 2  # max test notifications to the same target user per hour


def _check_test_notify_rate(admin_id: int, target_user_id: int, db: Session) -> None:
    """DB-backed rate limit for test notifications.

    Two independent limits, both stored in system_settings:
    - Per-admin:  max _TEST_NOTIFY_LIMIT sends per hour (prevents admin spam overall).
    - Per-target: max _TEST_NOTIFY_TARGET_LIMIT sends to the same user per hour
                  (limits blast radius of a compromised admin account).
    """
    hour_str = datetime.now(timezone.utc).strftime("%Y%m%d%H")

    def _check_and_bump(settings_key: str, count_key: str, limit: int, label: str) -> None:
        row = db.execute(
            text("SELECT value FROM system_settings WHERE key = :k"), {"k": settings_key}
        ).scalar()
        counts: dict = json.loads(row) if row else {}
        counts = {k: v for k, v in counts.items() if k.endswith(f":{hour_str}")}
        if counts.get(count_key, 0) >= limit:
            raise HTTPException(status_code=429, detail=f"Rate limit: max {limit} {label} per hour")
        counts[count_key] = counts.get(count_key, 0) + 1
        serialized = json.dumps(counts)
        if row is not None:
            db.execute(
                text("UPDATE system_settings SET value = :v WHERE key = :k"),
                {"v": serialized, "k": settings_key},
            )
        else:
            db.execute(
                text("INSERT INTO system_settings (key, value) VALUES (:k, :v)"),
                {"k": settings_key, "v": serialized},
            )

    _check_and_bump(
        "test_notify_counts",
        f"{admin_id}:{hour_str}",
        _TEST_NOTIFY_LIMIT,
        "test notifications per admin",
    )
    _check_and_bump(
        "test_notify_target_counts",
        f"{target_user_id}:{hour_str}",
        _TEST_NOTIFY_TARGET_LIMIT,
        "test notifications to the same user",
    )
    db.commit()


@router.post("/test-notify", response_model=TestNotifyResult)
def admin_test_notify(
    body: TestNotifyRequest,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
):
    _check_test_notify_rate(admin.id, body.user_id, db)

    user = db.query(User).filter(User.id == body.user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    from scaffold.notifications import PushResult, send_push
    payload = {"title": body.title, "body": body.body}
    subs = db.query(PushSubscription).filter(PushSubscription.user_id == user.id).all()
    push_sent = push_failed = 0
    removed = 0
    for sub in subs:
        # PushResult is a str Enum, so every member is truthy — `if ok:` counted
        # a timeout as a success and never deleted anything. Only GONE means the
        # push service has actually dropped the subscription; a transient
        # failure keeps it, exactly as the daily job does.
        result = send_push(sub, payload)
        if result is PushResult.SENT:
            push_sent += 1
        else:
            push_failed += 1
            if result is PushResult.GONE:
                db.delete(sub)
                removed += 1
    if removed:
        db.commit()

    email_sent = False
    email_skipped_reason = None
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
    if not pref or not pref.enabled:
        email_skipped_reason = "user has email notifications disabled"
    else:
        from scaffold.email_sender import send_email, email_configured, app_url
        if not email_configured():
            email_skipped_reason = "email provider or sender is not configured"
        else:
            try:
                from html import escape as _esc
                url = app_url()
                link_html = f'<a href="{url}" style="color: #4472C4;">Open Epic Stocks</a>' if url else ""
                html_body = (
                    f'<div style="font-family: sans-serif; max-width: 480px;">'
                    f'<h2 style="color: #4472C4;">Epic Stocks</h2>'
                    f'<h3 style="margin-bottom: 4px;">{_esc(body.title)}</h3>'
                    f'<p style="color: #374151;">{_esc(body.body)}</p>'
                    + (f'<p>{link_html}</p>' if link_html else "")
                    + '<p style="font-size: 12px; color: #9CA3AF;">This is a test notification.</p>'
                    '</div>'
                )
                email_sent = send_email(
                    user.email,
                    body.title,
                    body.body,
                    html_body,
                )
                if not email_sent:
                    email_skipped_reason = "send failed (check server logs)"
            except Exception as exc:
                import traceback as tb
                logger.exception("Error sending test email to %s", user.email)
                db.add(ErrorLog(
                    method="POST",
                    path="/api/admin/test-notify",
                    error_type=type(exc).__name__,
                    error_message=str(exc),
                    traceback=tb.format_exc(),
                    user_id=admin.id,
                ))
                db.commit()
                email_skipped_reason = "send failed (check server logs)"

    return TestNotifyResult(push_sent=push_sent, push_failed=push_failed, email_sent=email_sent, email_skipped_reason=email_skipped_reason)


# ============================================================
# Client IP diagnostics
# ============================================================

class ClientIpReport(BaseModel):
    resolved_ip: str
    rate_limit_bucket: str
    source: str
    client_ip_header: str | None
    trusted_proxy_hops: int
    observed_headers: dict[str, str]
    socket_peer: str | None
    looks_correct: bool
    note: str


@router.get("/client-ip", response_model=ClientIpReport)
def admin_client_ip(request: Request, admin: User = Depends(get_admin_user)):
    """What the app believes about the caller's address, and why.

    Getting the proxy configuration wrong fails silently and in the worst
    direction: behind Cloudflare with TRUSTED_PROXY_HOPS left at 1, every
    caller resolves to a Cloudflare edge address and the anonymous rate limits
    collapse into a handful of shared buckets. Nothing in a log makes that
    obvious, so this endpoint states it outright — open it from your own
    browser and check that resolved_ip is the address you actually browse from.

    Only the address-bearing headers are echoed, never the whole request.
    """
    from scaffold.client_ip import configured_ip_header, resolve_client_ip, trusted_proxy_hops
    from scaffold.rate_limit import _ip_bucket

    resolved, source = resolve_client_ip(request)
    header_name = configured_ip_header()
    interesting = ("cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip")
    observed = {k: v for k, v in request.headers.items() if k.lower() in interesting}
    peer = request.client.host if request.client else None

    # The failure this exists to catch: a resolved address that is the proxy's
    # rather than a caller's.
    forwarded = [p.strip() for p in observed.get("x-forwarded-for", "").split(",") if p.strip()]
    resolved_is_last_hop = bool(forwarded) and resolved == forwarded[-1] and len(forwarded) > 1
    looks_correct = resolved != UNKNOWN and resolved != peer and not resolved_is_last_hop

    if resolved == UNKNOWN:
        note = ("No address could be established, so every anonymous caller shares one "
                "bucket. Check TRUSTED_PROXY_HOPS against the proxies actually in front.")
    elif resolved_is_last_hop:
        note = ("The resolved address is the last entry in X-Forwarded-For, which is the "
                "nearest proxy rather than the caller. Behind Cloudflare set "
                "CLIENT_IP_HEADER=CF-Connecting-IP, or raise TRUSTED_PROXY_HOPS to 2.")
    elif resolved == peer:
        note = ("The resolved address is the socket peer, which behind any reverse proxy "
                "is the proxy itself. Set TRUSTED_PROXY_HOPS to the number of proxies in front.")
    else:
        note = ("Confirm resolved_ip is the address you are browsing from. If it is not, "
                "the anonymous rate limits are keyed on the wrong thing.")

    return ClientIpReport(
        resolved_ip=resolved,
        rate_limit_bucket=_ip_bucket(resolved),
        source=source,
        client_ip_header=header_name or None,
        trusted_proxy_hops=trusted_proxy_hops(),
        observed_headers=observed,
        socket_peer=peer,
        looks_correct=looks_correct,
        note=note,
    )


# ============================================================
# Maintenance mode
# ============================================================

class EdgeActionCount(BaseModel):
    action: str
    count: int


class EdgeSummary(BaseModel):
    environment: str
    state: str
    reason: str | None = None
    collected_at_utc: str | None = None
    window_start_utc: str | None = None
    window_end_utc: str | None = None
    records: list[EdgeActionCount] = []
    record_limit_reached: bool = False
    cache_age_seconds: int | None = None


@router.get("/edge-summary", response_model=EdgeSummary)
def admin_edge_summary(admin: User = Depends(get_admin_user)):
    """Cloudflare WAF action counts for this hostname — the same read as the admin connector."""
    from services.diagnostic_sources import edge_summary
    return edge_summary()


class MaintenanceStatus(BaseModel):
    active: bool


class MaintenanceRequest(BaseModel):
    active: bool


@router.get("/maintenance", response_model=MaintenanceStatus)
def get_maintenance(admin: User = Depends(get_admin_user)):
    return MaintenanceStatus(active=is_maintenance_active())


@router.post("/maintenance", response_model=MaintenanceStatus)
def set_maintenance_endpoint(body: MaintenanceRequest, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _admin_action(lambda a: a.set_maintenance(db, _browser(admin), body.active))
    return MaintenanceStatus(active=body.active)


class EpicModeStatus(BaseModel):
    active: bool


class EpicModeRequest(BaseModel):
    active: bool


@router.get("/epic-mode", response_model=EpicModeStatus)
def get_epic_mode(admin: User = Depends(get_admin_user)):
    return EpicModeStatus(active=is_epic_mode())


@router.post("/epic-mode", response_model=EpicModeStatus)
def set_epic_mode_endpoint(body: EpicModeRequest, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    set_epic_mode(db, body.active)
    return EpicModeStatus(active=body.active)


# ============================================================
# AI connections (MCP)
# ============================================================

class McpHostOut(BaseModel):
    id: int
    label: str
    pattern: str
    match_type: str
    enabled: bool


class McpRejectedOut(BaseModel):
    id: int
    redirect_uri: str
    client_name: str | None
    reason: str | None
    attempts: int
    first_seen: str | None
    last_seen: str | None


class McpActionRequestOut(BaseModel):
    id: int
    action: str
    description: str
    consequence: str | None = None
    label: str | None = None
    match_type: str | None = None
    pattern: str | None = None
    rule_id: int | None = None
    announcement: dict | None = None
    reason: str | None
    status: str
    client_name: str | None
    # Server-recorded attribution (#826): the connection that filed this
    # request, resolved from its grant row — as opposed to client_name,
    # which is the name the app claimed for itself. filed_connection_active
    # is False when that grant has since been disconnected.
    filed_by_account: str | None = None
    filed_by_client: str | None = None
    filed_connection_active: bool = False
    outcome: str | None
    decided_by: str | None
    requested_at: str | None
    decided_at: str | None


class McpStatus(BaseModel):
    enabled: bool
    hosts: list[McpHostOut]
    rejected: list[McpRejectedOut] = []
    requests: list[McpActionRequestOut] = []
    request_history: list[McpActionRequestOut] = []
    connections: int


class McpEnabledRequest(BaseModel):
    enabled: bool


class McpHostCreate(BaseModel):
    label: str = Field(min_length=1, max_length=60)
    # `host` is the field's name from before rules took full URIs.
    pattern: str | None = Field(None, min_length=1, max_length=500)
    host: str | None = Field(None, min_length=1, max_length=500)
    match_type: str | None = Field(None, max_length=10)


class McpHostUpdate(BaseModel):
    enabled: bool


def _iso(value) -> str | None:
    return value.isoformat() if value else None


def _mcp_status(db: Session) -> McpStatus:
    from scaffold.oauth.models import OAuthGrant, OAuthRedirectHost, OAuthRejectedRedirect
    from scaffold.oauth.settings import mcp_enabled

    rows = db.query(OAuthRedirectHost).order_by(
        OAuthRedirectHost.label, OAuthRedirectHost.pattern
    ).all()
    from scaffold.oauth import admin_requests

    def request_out(row):
        data = admin_requests.as_dict(row)
        payload = data.pop("payload") or {}
        # The grant id itself is an internal handle; what the admin needs
        # is who it was (#826). Resolve it to the connection the server
        # recorded at authorization time and the account that authorized
        # it, instead of dropping the only server-stamped identity and
        # leaving the self-claimed client_name as the whole attribution.
        grant_id = data.pop("grant_id", None)
        grant = db.get(OAuthGrant, grant_id) if grant_id else None
        account = db.get(User, grant.user_id) if grant else None
        return McpActionRequestOut(
            **data, label=payload.get("label"),
            match_type=payload.get("match_type"),
            pattern=payload.get("pattern"), rule_id=payload.get("rule_id"),
            announcement=payload if row.action == admin_requests.SEND_EMAIL_ANNOUNCEMENT
            and row.status == admin_requests.PENDING else None,
            filed_by_client=grant.client_name if grant else None,
            filed_by_account=account.email if account else None,
            filed_connection_active=grant is not None,
        )

    rejected = db.query(OAuthRejectedRedirect).order_by(
        OAuthRejectedRedirect.last_seen.desc()
    ).limit(50).all()
    return McpStatus(
        enabled=mcp_enabled(),
        hosts=[
            McpHostOut(id=r.id, label=r.label, pattern=r.pattern,
                       match_type=r.match_type or "host", enabled=bool(r.enabled))
            for r in rows
        ],
        rejected=[
            McpRejectedOut(id=r.id, redirect_uri=r.redirect_uri, client_name=r.client_name,
                           reason=r.reason, attempts=r.attempts or 1,
                           first_seen=_iso(r.first_seen), last_seen=_iso(r.last_seen))
            for r in rejected
        ],
        requests=[request_out(row) for row in admin_requests.pending(db)],
        request_history=[request_out(row) for row in admin_requests.history(db, 20)],
        connections=db.query(OAuthGrant).count(),
    )


def _normalize_rule(raw: str, match_type: str | None) -> tuple[str, str]:
    from scaffold.oauth.settings import normalize_rule
    try:
        return normalize_rule(raw, match_type)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None


@router.get("/mcp", response_model=McpStatus)
def get_mcp_settings(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    return _mcp_status(db)


@router.post("/mcp", response_model=McpStatus)
def set_mcp_enabled_endpoint(body: McpEnabledRequest, admin: User = Depends(get_admin_user),
                             db: Session = Depends(get_db)):
    """The master switch. Off, no new connections and every /mcp call gets 503.

    Existing grants are left alone: this is a pause, and revoking everyone's
    connections because an admin wanted to stop new ones for an afternoon would
    be a worse surprise than the pause itself.
    """
    from scaffold.oauth import admin_actions
    admin_actions.set_connections_enabled(db, _browser(admin), body.enabled)
    return _mcp_status(db)


@router.post("/mcp/hosts", response_model=McpStatus, status_code=201)
def add_mcp_host(body: McpHostCreate, admin: User = Depends(get_admin_user),
                 db: Session = Depends(get_db)):
    """Add a redirect rule. Refused URIs it now admits drop off the review list."""
    from scaffold.oauth import admin_actions

    raw = body.pattern or body.host
    if not raw:
        raise HTTPException(422, "Enter a callback URL or hostname")
    kind, pattern = _normalize_rule(raw, body.match_type)
    try:
        admin_actions.add_rule(db, _browser(admin), body.label.strip(), kind, pattern)
    except admin_actions.RuleConflict as exc:
        raise HTTPException(409, str(exc)) from None
    return _mcp_status(db)


@router.patch("/mcp/hosts/{host_id}", response_model=McpStatus)
def toggle_mcp_host(host_id: int, body: McpHostUpdate, admin: User = Depends(get_admin_user),
                    db: Session = Depends(get_db)):
    """Switching a provider off stops new authorizations and kills existing
    connections at their next token refresh — within the hour, not whenever
    their refresh token would have expired."""
    from scaffold.oauth import admin_actions

    try:
        admin_actions.set_rule_enabled(db, _browser(admin), host_id, body.enabled)
    except admin_actions.NotFound:
        raise HTTPException(404, "Host not found") from None
    return _mcp_status(db)


@router.delete("/mcp/hosts/{host_id}", response_model=McpStatus)
def delete_mcp_host(host_id: int, admin: User = Depends(get_admin_user),
                    db: Session = Depends(get_db)):
    from scaffold.oauth import admin_actions

    try:
        admin_actions.delete_rule(db, _browser(admin), host_id)
    except admin_actions.NotFound:
        raise HTTPException(404, "Host not found") from None
    return _mcp_status(db)


def _browser(admin: User):
    from scaffold.oauth.admin_actions import Actor
    return Actor(via="browser", email=admin.email)


class EmailAnnouncementDraft(BaseModel):
    subject: str = Field(min_length=1, max_length=160)
    body: str = Field(min_length=1, max_length=10_000)
    recipient_email: str | None = Field(None, max_length=254)


class EmailAnnouncementApproval(BaseModel):
    retry: bool = False
    expected_round: int = Field(ge=0, strict=True)


@router.get("/email-announcements")
def list_email_announcements(before_id: int | None = None, admin: User = Depends(get_admin_user),
                             db: Session = Depends(get_db)):
    from scaffold.email_announcements import history

    return history(db, before_id)


@router.post("/email-announcements")
def preview_email_announcement(body: EmailAnnouncementDraft, admin: User = Depends(get_admin_user),
                               db: Session = Depends(get_db)):
    from scaffold.email_announcements import create

    return _admin_action(lambda _: create(db, actor=_browser(admin), user_id=admin.id, **body.model_dump()))


@router.get("/email-announcements/{announcement_id}")
def read_email_announcement(announcement_id: int, failure_before_id: int | None = None,
                            admin: User = Depends(get_admin_user),
                            db: Session = Depends(get_db)):
    from scaffold.email_announcements import get, view

    return _admin_action(lambda _: view(db, get(db, announcement_id), failure_before_id=failure_before_id))


@router.post("/email-announcements/{announcement_id}/test")
def test_email_announcement(announcement_id: int, admin: User = Depends(get_admin_user),
                            db: Session = Depends(get_db)):
    from scaffold.email_announcements import get, test_email

    _admin_action(lambda _: test_email(db, get(db, announcement_id), admin, _browser(admin)))
    return {"accepted": True}


@router.post("/email-announcements/{announcement_id}/approve")
def approve_email_announcement(announcement_id: int, body: EmailAnnouncementApproval,
                               admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    from scaffold.email_announcements import get, view
    from scaffold.oauth import admin_requests

    def apply(_):
        request, _ = admin_requests.file_request(
            db, admin_requests.SEND_EMAIL_ANNOUNCEMENT, {"announcement_id": announcement_id, **body.model_dump()},
            reason=None, client_name=None, grant_id=None, actor_email=admin.email, via="browser",
        )
        result = admin_requests.decide(db, request.id, approve=True, admin_email=admin.email)
        if result.status != admin_requests.APPROVED:
            raise ValueError(result.outcome or "Could not queue the email")
        return view(db, get(db, announcement_id))

    return _admin_action(apply)


def _admin_action(call):
    """Run a shared, journalled admin action for a browser endpoint."""
    from scaffold.oauth import admin_actions
    try:
        return call(admin_actions)
    except admin_actions.NotFound as exc:
        raise HTTPException(404, str(exc).strip("'\"")) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


class EmailSenderUpdate(BaseModel):
    display_name: str = Field(max_length=email_settings.MAX_DISPLAY_NAME)
    email_address: str = Field(max_length=email_settings.MAX_EMAIL_ADDRESS)
    expected_from: str = Field(max_length=500)


@router.get("/email-sender")
def get_email_sender(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    return email_settings.sender_status(db)


@router.put("/email-sender")
def put_email_sender(body: EmailSenderUpdate, admin: User = Depends(get_admin_user),
                     db: Session = Depends(get_db)):
    from scaffold.oauth import admin_actions

    try:
        return admin_actions.set_email_sender(db, _browser(admin), **body.model_dump())
    except email_settings.SenderChanged as exc:
        raise HTTPException(409, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


def _decide_request(db: Session, request_id: int, admin: User, approve: bool) -> McpStatus:
    from scaffold.oauth import admin_requests

    try:
        row = admin_requests.decide(db, request_id, approve=approve, admin_email=admin.email)
    except admin_requests.NotPending as exc:
        raise HTTPException(409, str(exc)) from None
    if row is None:
        raise HTTPException(404, "Request not found")
    return _mcp_status(db)


@router.post("/mcp/requests/{request_id}/approve", response_model=McpStatus)
def approve_mcp_request(request_id: int, admin: User = Depends(get_admin_user),
                        db: Session = Depends(get_db)):
    """Carry out a change an AI assistant filed. Validation runs again here."""
    return _decide_request(db, request_id, admin, True)


@router.post("/mcp/requests/{request_id}/reject", response_model=McpStatus)
def reject_mcp_request(request_id: int, admin: User = Depends(get_admin_user),
                       db: Session = Depends(get_db)):
    return _decide_request(db, request_id, admin, False)


@router.delete("/mcp/rejected/{rejected_id}", response_model=McpStatus)
def dismiss_rejected_redirect(rejected_id: int, admin: User = Depends(get_admin_user),
                              db: Session = Depends(get_db)):
    from scaffold.oauth import admin_actions

    try:
        admin_actions.dismiss_refused(db, _browser(admin), rejected_id)
    except admin_actions.NotFound:
        raise HTTPException(404, "Not found") from None
    return _mcp_status(db)


class AdminJournalEntryOut(BaseModel):
    id: int
    at_utc: str | None
    environment: str | None
    via: str
    actor_email: str | None
    grant_id: int | None
    client_name: str | None
    action: str
    target_type: str | None
    target_id: int | None
    request_id: int | None
    before: dict | list | str | None
    after: dict | list | str | None
    outcome: str
    detail: str | None


def admin_journal_entries(db: Session, *, limit: int = 50, before_id: int | None = None,
                          action: str | None = None, via: str | None = None,
                          target_type: str | None = None, target_id: int | None = None,
                          since=None) -> list[dict]:
    """The admin action journal, newest first. Shared by the HTTP endpoint and the admin MCP."""
    from scaffold.oauth.admin_journal import as_dict
    from scaffold.oauth.models import AdminActionJournal as J

    q = db.query(J)
    if before_id:
        q = q.filter(J.id < before_id)
    if action:
        q = q.filter(J.action == action)
    if via:
        q = q.filter(J.via == via)
    if target_type:
        q = q.filter(J.target_type == target_type)
    if target_id is not None:
        q = q.filter(J.target_id == target_id)
    if since is not None:
        q = q.filter(J.at >= since)
    return [as_dict(row) for row in q.order_by(J.id.desc()).limit(limit).all()]


@router.get("/mcp/journal", response_model=list[AdminJournalEntryOut])
def get_admin_journal(limit: int = 50, before_id: int | None = None, action: str | None = None,
                      via: str | None = None, target_type: str | None = None,
                      target_id: int | None = None, since_hours: int | None = None,
                      admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    since = (datetime.now(timezone.utc) - timedelta(hours=max(1, min(since_hours, 24 * 90)))
             if since_hours else None)
    return admin_journal_entries(db, limit=max(1, min(limit, 200)), before_id=before_id,
                                 action=action, via=via, target_type=target_type,
                                 target_id=target_id, since=since)


@router.delete("/mcp/connections/{grant_id}", response_model=McpStatus)
def admin_revoke_connection(grant_id: int, admin: User = Depends(get_admin_user),
                            db: Session = Depends(get_db)):
    """Revoke one person's AI connection — containment for a single compromised one."""
    from scaffold.oauth import admin_actions

    try:
        admin_actions.revoke_connection(db, _browser(admin), grant_id)
    except admin_actions.NotFound:
        raise HTTPException(404, "Connection not found") from None
    return _mcp_status(db)


class McpUserUsage(BaseModel):
    user_id: int
    email: str
    connections: int
    clients: list[str]
    last_used_at: str | None
    calls_7d: int
    calls_30d: int


class McpToolUsage(BaseModel):
    tool: str
    calls_7d: int
    calls_30d: int


class McpUsageReport(BaseModel):
    users: list[McpUserUsage]
    tools: list[McpToolUsage]
    calls_24h: int
    calls_7d: int
    calls_30d: int
    errors_7d: int
    denied_7d: int
    audit_rows: int


@router.get("/mcp/usage", response_model=McpUsageReport)
def mcp_usage(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """Who is using AI connections, and how much.

    Counts and tool names only. The audit table holds no financial data, so
    there is none here either — the same line admin endpoints already hold.
    """
    from sqlalchemy import func as _func

    from scaffold.oauth.audit import DENIED, ERROR, TOOL_CALL
    from scaffold.oauth.models import McpAudit, OAuthGrant

    now = datetime.now(timezone.utc)
    day, week, month = now - timedelta(days=1), now - timedelta(days=7), now - timedelta(days=30)

    def _calls(since, extra=None):
        query = db.query(_func.count(McpAudit.id)).filter(
            McpAudit.event == TOOL_CALL, McpAudit.created_at >= since
        )
        return (query.filter(extra) if extra is not None else query).scalar() or 0

    per_user: dict[int, dict] = {}
    for grant in db.query(OAuthGrant).all():
        entry = per_user.setdefault(grant.user_id, {
            "connections": 0, "clients": [], "last_used_at": None,
        })
        entry["connections"] += 1
        if grant.client_name and grant.client_name not in entry["clients"]:
            entry["clients"].append(grant.client_name)
        if grant.last_used_at and (
            entry["last_used_at"] is None or grant.last_used_at > entry["last_used_at"]
        ):
            entry["last_used_at"] = grant.last_used_at

    # An account that has since disconnected still shows its usage — hiding it
    # would mean the record disappears exactly when someone looks into it.
    for user_id, in db.query(McpAudit.user_id).filter(
        McpAudit.created_at >= month
    ).distinct().all():
        per_user.setdefault(user_id, {"connections": 0, "clients": [], "last_used_at": None})

    def _user_calls(user_id: int, since) -> int:
        return db.query(_func.count(McpAudit.id)).filter(
            McpAudit.user_id == user_id,
            McpAudit.event == TOOL_CALL,
            McpAudit.created_at >= since,
        ).scalar() or 0

    emails = {u.id: u.email for u in db.query(User).filter(User.id.in_(per_user)).all()}
    users = [
        McpUserUsage(
            user_id=user_id,
            email=emails.get(user_id, "(deleted)"),
            connections=entry["connections"],
            clients=entry["clients"],
            last_used_at=entry["last_used_at"].isoformat() if entry["last_used_at"] else None,
            calls_7d=_user_calls(user_id, week),
            calls_30d=_user_calls(user_id, month),
        )
        for user_id, entry in per_user.items()
    ]
    users.sort(key=lambda u: (-u.calls_30d, u.email))

    tool_rows = db.query(
        McpAudit.tool, _func.count(McpAudit.id)
    ).filter(
        McpAudit.event == TOOL_CALL, McpAudit.created_at >= month, McpAudit.tool.isnot(None)
    ).group_by(McpAudit.tool).all()
    tools = [
        McpToolUsage(
            tool=tool,
            calls_7d=db.query(_func.count(McpAudit.id)).filter(
                McpAudit.tool == tool, McpAudit.event == TOOL_CALL,
                McpAudit.created_at >= week,
            ).scalar() or 0,
            calls_30d=count,
        )
        for tool, count in tool_rows
    ]
    tools.sort(key=lambda t: -t.calls_30d)

    return McpUsageReport(
        users=users,
        tools=tools,
        calls_24h=_calls(day),
        calls_7d=_calls(week),
        calls_30d=_calls(month),
        errors_7d=_calls(week, McpAudit.outcome == ERROR),
        denied_7d=_calls(week, McpAudit.outcome == DENIED),
        audit_rows=db.query(_func.count(McpAudit.id)).scalar() or 0,
    )


# ============================================================
# Flexible loan payoff methods
# ============================================================

class FlexiblePayoffStatus(BaseModel):
    active: bool


class FlexiblePayoffRequest(BaseModel):
    active: bool


@router.get("/flexible-payoff", response_model=FlexiblePayoffStatus)
def get_flexible_payoff(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    from scaffold.models import GrantProgramSettings
    row = db.query(GrantProgramSettings).filter(GrantProgramSettings.id == 1).one_or_none()
    return FlexiblePayoffStatus(active=bool(row.flexible_payoff_enabled) if row else False)


@router.post("/flexible-payoff", response_model=FlexiblePayoffStatus)
def set_flexible_payoff(body: FlexiblePayoffRequest, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _admin_action(lambda a: a.set_flexible_payoff(db, _browser(admin), body.active))
    return FlexiblePayoffStatus(active=body.active)


class TipTypeReport(BaseModel):
    type: str
    unique_users: int
    total_savings: float


class TipsReport(BaseModel):
    unique_users_accepted: int
    total_estimated_savings: float
    by_type: list[TipTypeReport]


@router.get("/tips-report", response_model=TipsReport)
def get_tips_report(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    rows = (
        db.query(
            TipAcceptance.tip_type,
            func.count(func.distinct(TipAcceptance.user_id)).label("unique_users"),
            func.sum(TipAcceptance.savings_estimate).label("total_savings"),
        )
        .group_by(TipAcceptance.tip_type)
        .all()
    )
    by_type = [
        TipTypeReport(type=r.tip_type, unique_users=r.unique_users, total_savings=round(r.total_savings or 0.0, 2))
        for r in rows
    ]
    unique_users_accepted = db.query(func.count(func.distinct(TipAcceptance.user_id))).scalar() or 0
    total_savings = sum(r.total_savings for r in by_type)
    return TipsReport(
        unique_users_accepted=unique_users_accepted,
        total_estimated_savings=round(total_savings, 2),
        by_type=by_type,
    )


# ============================================================
# Email lookup — search by email across all relevant tables
# ============================================================

class EmailLookupResult(BaseModel):
    email: str
    has_account: bool
    user_id: int | None = None
    user_name: str | None = None
    is_admin: bool = False
    email_notifications_enabled: bool | None = None
    invitation_opt_out: bool = False
    opt_out_id: int | None = None
    blocked_from_receiving: bool = False
    blocked_id: int | None = None
    blocked_reason: str | None = None
    sending_blocked: bool = False
    sending_block_id: int | None = None
    sending_block_reason: str | None = None
    invitations_sent: int = 0
    invitations_received: int = 0


@router.get("/email-lookup", response_model=EmailLookupResult)
def email_lookup(email: str, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    email = email.strip().lower()
    if not email:
        raise HTTPException(400, "Email required")

    admin_emails = get_admin_emails()

    user = db.query(User).filter(User.email == email).first()
    opt_out = db.query(InvitationOptOut).filter(InvitationOptOut.email == email).first()
    blocked = db.query(BlockedEmail).filter(BlockedEmail.email == email).first()

    # Count invitations sent to this email (even if no account)
    invitations_to_email = db.query(func.count(Invitation.id)).filter(Invitation.invitee_email == email).scalar() or 0

    result = EmailLookupResult(
        email=email,
        has_account=user is not None,
        invitation_opt_out=opt_out is not None,
        opt_out_id=opt_out.id if opt_out else None,
        blocked_from_receiving=blocked is not None,
        blocked_id=blocked.id if blocked else None,
        blocked_reason=blocked.reason if blocked else None,
        invitations_received=invitations_to_email,
    )

    if user:
        result.user_id = user.id
        result.user_name = user.name
        result.is_admin = user.email.lower() in admin_emails
        pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
        result.email_notifications_enabled = bool(pref.enabled) if pref else None
        send_block = db.query(InviteSendingBlock).filter(InviteSendingBlock.user_id == user.id).first()
        result.sending_blocked = send_block is not None
        result.sending_block_id = send_block.id if send_block else None
        result.sending_block_reason = send_block.reason if send_block else None
        result.invitations_sent = db.query(func.count(Invitation.id)).filter(Invitation.inviter_id == user.id).scalar() or 0
        result.invitations_received = db.query(func.count(Invitation.id)).filter(Invitation.invitee_id == user.id).scalar() or 0

    return result


# ============================================================
# Admin: User detail (invitations, email status)
# ============================================================

class InvitationSummary(BaseModel):
    id: int
    invitee_email: str
    status: str
    created_at: str | None
    accepted_at: str | None
    invitee_name: str | None = None


class ReceivedInvitationSummary(BaseModel):
    id: int
    inviter_email: str
    inviter_name: str | None
    status: str
    accepted_at: str | None


class UserDetail(BaseModel):
    id: int
    email: str
    name: str | None
    is_admin: bool
    created_at: str
    last_login: str | None
    grant_count: int
    loan_count: int
    price_count: int
    email_notifications_enabled: bool | None
    push_subscriptions: int
    invitation_opt_out: bool
    sending_blocked: bool
    sending_block_reason: str | None = None
    invitations_sent: list[InvitationSummary]
    invitations_received: list[ReceivedInvitationSummary]


@router.get("/users/{user_id}/detail", response_model=UserDetail)
def admin_user_detail(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(404, "User not found")

    admin_emails = get_admin_emails()
    gc = db.query(func.count(Grant.id)).filter(Grant.user_id == user.id).scalar()
    lc = db.query(func.count(Loan.id)).filter(Loan.user_id == user.id).scalar()
    pc = db.query(func.count(Price.id)).filter(Price.user_id == user.id).scalar()
    push_count = db.query(func.count(PushSubscription.id)).filter(PushSubscription.user_id == user.id).scalar()
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
    opt_out = db.query(InvitationOptOut).filter(InvitationOptOut.email == user.email.lower()).first()
    send_block = db.query(InviteSendingBlock).filter(InviteSendingBlock.user_id == user.id).first()

    sent = db.query(Invitation).filter(Invitation.inviter_id == user.id).order_by(Invitation.created_at.desc()).all()
    received = db.query(Invitation).filter(Invitation.invitee_id == user.id, Invitation.status == "accepted").order_by(Invitation.accepted_at.desc()).all()

    sent_summaries = []
    for inv in sent:
        invitee = db.get(User, inv.invitee_id) if inv.invitee_id else None
        sent_summaries.append(InvitationSummary(
            id=inv.id,
            invitee_email=inv.invitee_email,
            status=inv.status,
            created_at=inv.created_at.isoformat() if inv.created_at else None,
            accepted_at=inv.accepted_at.isoformat() if inv.accepted_at else None,
            invitee_name=invitee.name if invitee else None,
        ))

    received_summaries = []
    for inv in received:
        inviter = db.get(User, inv.inviter_id) if inv.inviter_id else None
        received_summaries.append(ReceivedInvitationSummary(
            id=inv.id,
            inviter_email=inviter.email if inviter else "?",
            inviter_name=inviter.name if inviter else None,
            status=inv.status,
            accepted_at=inv.accepted_at.isoformat() if inv.accepted_at else None,
        ))

    return UserDetail(
        id=user.id,
        email=user.email,
        name=user.name,
        is_admin=user.email.lower() in admin_emails,
        created_at=user.created_at.isoformat() if user.created_at else "",
        last_login=user.last_login.isoformat() if user.last_login else None,
        grant_count=gc,
        loan_count=lc,
        price_count=pc,
        email_notifications_enabled=bool(pref.enabled) if pref else None,
        push_subscriptions=push_count,
        invitation_opt_out=opt_out is not None,
        sending_blocked=send_block is not None,
        sending_block_reason=send_block.reason if send_block else None,
        invitations_sent=sent_summaries,
        invitations_received=received_summaries,
    )


# ============================================================
# Admin: Invitation opt-out management
# ============================================================

@router.delete("/opt-outs/{opt_out_id}", status_code=204)
def clear_opt_out(opt_out_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    entry = db.get(InvitationOptOut, opt_out_id)
    if not entry:
        raise HTTPException(404, "Opt-out entry not found")
    db.delete(entry)
    db.commit()


@router.delete("/opt-outs", status_code=204)
def clear_opt_out_by_email(email: str, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    email = email.strip().lower()
    entry = db.query(InvitationOptOut).filter(InvitationOptOut.email == email).first()
    if not entry:
        raise HTTPException(404, "No opt-out found for this email")
    db.delete(entry)
    db.commit()


# ============================================================
# Admin: Invite sending block management
# ============================================================

class SendingBlockRequest(BaseModel):
    reason: str = ""


@router.post("/users/{user_id}/block-sending", status_code=201)
def block_sending(user_id: int, body: SendingBlockRequest, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    if db.get(User, user_id) and db.query(InviteSendingBlock).filter(InviteSendingBlock.user_id == user_id).first():
        raise HTTPException(409, "User is already blocked from sending")
    _admin_action(lambda a: a.block_sending(db, _browser(admin), user_id, body.reason))
    return {"blocked": True}


@router.delete("/users/{user_id}/block-sending", status_code=204)
def unblock_sending(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    _admin_action(lambda a: a.unblock_sending(db, _browser(admin), user_id))


# ============================================================
# Admin: Reset invitations for a user
# ============================================================

@router.post("/users/{user_id}/reset-invitations", status_code=200)
def reset_invitations(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """Revoke outgoing invitations and cancel incoming requests and access."""
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(404, "User not found")

    sent = db.query(Invitation).filter(
        Invitation.inviter_id == user_id,
        Invitation.status.in_(["pending", "requested", "accepted"]),
    ).all()
    revoked = 0
    for inv in sent:
        inv.status = "revoked"
        revoked += 1

    # Also clean up any invitations where this user is the invitee
    received = db.query(Invitation).filter(
        Invitation.invitee_id == user_id,
        Invitation.status.in_(["requested", "accepted"]),
    ).all()
    access_removed = 0
    for inv in received:
        inv.status = "revoked"
        access_removed += 1

    db.commit()
    return {"revoked_sent": revoked, "access_removed": access_removed}


# ============================================================
# Admin: Re-enable email notifications for a user
# ============================================================

@router.post("/users/{user_id}/reenable-email", status_code=200)
def reenable_email(user_id: int, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """Re-enable email notifications for a user who unsubscribed."""
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(404, "User not found")
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user_id).first()
    if not pref:
        pref = EmailPreference(user_id=user_id, enabled=1)
        db.add(pref)
    else:
        pref.enabled = 1
    db.commit()
    return {"enabled": True}


# ============================================================
# Encryption key rotation
# ============================================================

def _rotation_lock(db, *, wait=False) -> bool:
    if db.get_bind().dialect.name != "postgresql":
        return True
    params = {"k": _ROTATION_LOCK_KEY}
    if wait:
        db.execute(text("SELECT pg_advisory_xact_lock(:k)"), params)
        return True
    return bool(db.scalar(text("SELECT pg_try_advisory_xact_lock(:k)"), params))


def _get_snapshot(db) -> dict[int, str] | None:
    """Read the rotation snapshot from system_settings, or return None if absent."""
    row = db.execute(
        text("SELECT value FROM system_settings WHERE key = 'rotation_snapshot'")
    ).scalar()
    if row is None:
        return None
    return {int(k): v for k, v in json.loads(row).items()}


def _begin_rotation(db, snapshot: dict[int, str]) -> bool:
    result = db.execute(
        text("INSERT INTO system_settings (key, value) VALUES ('rotation_snapshot', :v) "
             "ON CONFLICT (key) DO NOTHING"),
        {"v": json.dumps(snapshot)},
    )
    if result.rowcount != 1:
        db.rollback()
        return False
    set_maintenance(db, True)
    return True


def _delete_snapshot(db) -> None:
    db.execute(text("DELETE FROM system_settings WHERE key = 'rotation_snapshot'"))


class RotationStatus(BaseModel):
    snapshot_exists: bool
    maintenance_active: bool


@router.get("/rotation-status", response_model=RotationStatus)
def get_rotation_status(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """Return whether an interrupted rotation snapshot exists in the DB."""
    snapshot = _get_snapshot(db)
    return RotationStatus(
        snapshot_exists=snapshot is not None,
        maintenance_active=is_maintenance_active(),
    )


@router.post("/rotation-restore", status_code=200)
def rotation_restore(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """Restore users.encrypted_key from the DB snapshot left by a crashed rotation.

    Safe to call when rotation completed successfully and the snapshot row is
    stale — the endpoint just returns 404 if no snapshot exists.
    """
    if not _rotation_lock(db):
        raise HTTPException(status_code=409, detail="Another rotation is already in progress")
    snapshot = _get_snapshot(db)
    if snapshot is None:
        raise HTTPException(status_code=404, detail="No rotation snapshot found")

    for uid, enc_key in snapshot.items():
        db.execute(
            text("UPDATE users SET encrypted_key = :k WHERE id = :id"),
            {"k": enc_key, "id": uid},
        )
    _delete_snapshot(db)
    set_maintenance(db, False)
    return {"restored": len(snapshot)}


@router.post("/rotate-key")
def rotate_key(admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """Rotate the master encryption key, streaming progress for the browser."""
    def event_stream():
        for event in key_rotation_events(db):
            yield f"data: {json.dumps(event)}\n\n"

    return StreamingResponse(event_stream(), media_type="text/event-stream")


def key_rotation_events(db: Session):
    """Re-wrap and verify user keys, preserving the snapshot/rollback protocol."""
    import scaffold.crypto as crypto_module
    from scaffold.rotate_master_key import encrypt_user_key as _wrap, decrypt_user_key as _unwrap

    def event(step: str, msg: str) -> dict:
        return {"step": step, "msg": msg}

    if not crypto_module.encryption_enabled():
        yield event("error", "Encryption is not enabled (KEY_ENCRYPTION_KEY not set)")
        return
    old_master = crypto_module.ENCRYPTION_MASTER_KEY

    # Serialize snapshot creation across replicas. The committed snapshot
    # prevents another rotation until this one completes or is recovered.
    if not _rotation_lock(db):
        yield event("error", "Another rotation is already in progress")
        return

    user_keys = text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL")
    snapshot = dict(db.execute(user_keys).all())
    if not _begin_rotation(db, snapshot):
        yield event("error", "A rotation snapshot already exists. Check rotation status before retrying.")
        return
    # set_maintenance committed the recovery point. Reacquire before
    # streaming progress, and stop if a restore already consumed it.
    _rotation_lock(db, wait=True)
    if _get_snapshot(db) != snapshot:
        yield event("error", "Rotation interrupted. Check rotation status before retrying.")
        return
    yield event("snapshot", f"Snapshotted {len(snapshot)} user key(s) to DB")
    yield event("maintenance", "Maintenance mode ON")

    error_msg = None
    try:
        # Wait for key writers, then include accounts provisioned across
        # the snapshot commit. Later writers wait for the new master.
        if db.get_bind().dialect.name == "postgresql":
            db.execute(text(
                "SELECT value FROM system_settings WHERE key = 'master_key' FOR UPDATE"
            )).scalar_one()
        current = dict(db.execute(user_keys).all())
        new_master = secrets.token_hex(32)
        new_wrapped = {uid: _wrap(_unwrap(key, old_master), new_master)
                       for uid, key in current.items()}
        yield event("rotating", f"Re-wrapped {len(new_wrapped)} user key(s)")

        for uid, new_enc in new_wrapped.items():
            db.execute(
                text("UPDATE users SET encrypted_key = :k WHERE id = :id"),
                {"k": new_enc, "id": uid},
            )
        for new_enc in new_wrapped.values():
            _unwrap(new_enc, new_master)
        yield event("smoke", "All user keys verified")

        # Remove the old snapshot in the same commit as both levels of keys.
        _delete_snapshot(db)
        crypto_module.update_master_key(new_master, db)
    except Exception:
        db.rollback()
        error_msg = "Key rotation failed. Check rotation status before retrying."
        _rotation_lock(db, wait=True)
        if _get_snapshot(db) == snapshot:
            _delete_snapshot(db)
            set_maintenance(db, False)
    if error_msg:
        yield event("rollback", "Rotation transaction rolled back")
        yield event("error", error_msg)
        # Notify all admins of the failure
        try:
            from scaffold.email_sender import send_email, email_configured, app_url
            from scaffold.auth import get_admin_emails
            if email_configured():
                subject = "Key rotation failed — manual intervention may be required"
                body = (
                    f"Key rotation failed with error:\n\n{error_msg}\n\n"
                    "If the app is still in "
                    "maintenance mode, log in to the admin panel and restore from the "
                    f"snapshot or disable maintenance manually.\n\n{app_url()}/admin#maintenance"
                )
                for email in get_admin_emails():
                    send_email(email, subject, body)
        except Exception:
            pass
    else:
        yield event("persist", "New key saved to DB — all replicas will reload automatically")
        yield event("done", "Rotation complete. New key is live on all replicas.")


@router.get('/onboarding-funnel')
def onboarding_funnel(days: int = 30, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    from scaffold.onboarding import report
    if not 1 <= days <= 180:
        raise HTTPException(422, 'days must be from 1 to 180')
    return report(db, days)


class OnboardingAction(BaseModel):
    model_config = {'extra': 'forbid'}
    action: str
    confirm: bool = False


@router.post('/onboarding-action')
def onboarding_action(body: OnboardingAction, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    from scaffold.oauth import admin_actions
    actor = admin_actions.Actor(via='browser', email=admin.email)
    if body.action not in ('pause', 'resume', 'cleanup') or not body.confirm:
        raise HTTPException(422, 'Choose pause, resume or cleanup and explicitly confirm')
    return {'result': {'pause': admin_actions.pause_onboarding, 'resume': admin_actions.resume_onboarding,
                       'cleanup': admin_actions.cleanup_onboarding}[body.action](db, actor)}
