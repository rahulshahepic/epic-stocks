"""Compose site-wide notices and deliver only approved recipient snapshots."""
import hashlib
import hmac
import os
from datetime import datetime, timedelta, timezone
from smtplib import SMTPDataError, SMTPRecipientsRefused, SMTPSenderRefused
from time import monotonic, sleep

from httpx import HTTPStatusError
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from scaffold import email_sender, email_settings
from scaffold.models import BlockedEmail, EmailAnnouncement, EmailAnnouncementRecipient, EmailPreference, User
from scaffold.oauth import admin_journal
from scaffold.rate_limit import check_rate_shared
from scaffold.errors import PublicValidationError

MAX_SUBJECT = 160
MAX_BODY = 10_000
RECIPIENT = EmailAnnouncementRecipient
DRAFT, PENDING, SENDING, ACCEPTED, FAILED, SKIPPED, UNCERTAIN = (
    "draft", "pending", "sending", "accepted", "failed", "skipped", "uncertain",
)


def _now():
    return datetime.now(timezone.utc)


def _fingerprint(email: str) -> str:
    from scaffold.auth import JWT_SECRET

    key = f"announcement-recipient:{JWT_SECRET}".encode()
    return hmac.new(key, email.strip().lower().encode(), hashlib.sha256).hexdigest()


def _eligible():
    return select(User.id, User.email).join(EmailPreference, EmailPreference.user_id == User.id).where(
        EmailPreference.enabled == 1,
        User.announcement_email_enabled.is_(True),
        User.is_synthetic.is_(False),
        User.email.contains("@"),
        ~select(BlockedEmail.id).where(BlockedEmail.email == func.lower(User.email)).exists(),
    )


def _content(value, label, max_length, *, multiline=False):
    if not isinstance(value, str) or not value.strip() or len(value) > max_length:
        raise PublicValidationError(f"{label} must be between 1 and {max_length} characters")
    value = value.replace("\r\n", "\n") if multiline else value
    if any(not (char.isprintable() or (multiline and char in "\n\t")) for char in value):
        raise PublicValidationError(f"{label} contains unsupported control characters")
    return value.strip()


def _delivery_problem(db: Session, expected_sender: str) -> str | None:
    if os.getenv("APP_ENV", "").strip().lower() == "staging":
        return "Staging can send a test to the current admin only"
    if not email_sender.app_url().startswith("https://"):
        return "Set an HTTPS app URL for the unsubscribe link before sending"
    status = email_settings.sender_status(db)
    if not status["configured"]:
        return "Outgoing email is not configured"
    if status["from"] != expected_sender:
        return "The sender changed. Restore the previewed sender or create a new draft"
    return None


def get(db: Session, announcement_id: int) -> EmailAnnouncement:
    row = db.get(EmailAnnouncement, announcement_id)
    if row is None:
        raise PublicValidationError("Email announcement not found")
    return row


def _counts(db: Session, announcement_id: int) -> dict[str, int]:
    values = dict(db.execute(
        select(RECIPIENT.status, func.count()).where(RECIPIENT.announcement_id == announcement_id)
        .group_by(RECIPIENT.status)
    ).all())
    return {key: values.get(key, 0) for key in (PENDING, SENDING, ACCEPTED, FAILED, SKIPPED, UNCERTAIN)}


def _snapshot_address(email: str | None, fingerprint: str | None) -> str | None:
    return email if email and fingerprint == _fingerprint(email) else None


def _single_email(db: Session, announcement_id: int) -> str | None:
    record = db.execute(select(RECIPIENT, User.email).outerjoin(User, RECIPIENT.user_id == User.id)
                        .where(RECIPIENT.announcement_id == announcement_id)).first()
    return _snapshot_address(record[1], record[0].email_fingerprint) if record else None


def view(db: Session, row: EmailAnnouncement, *, include_body=True, failure_before_id=None) -> dict:
    counts = _counts(db, row.id)
    result = {
        "id": row.id,
        "subject": row.subject,
        "from": row.sender,
        "audience": row.audience,
        "recipient_count": row.recipient_count,
        "send_round": row.send_round,
        "created_at": row.created_at.isoformat(),
        "approved_at": row.approved_at.isoformat() if row.approved_at else None,
        "status": DRAFT if not row.approved_at else (
            PENDING if counts[PENDING] or counts[SENDING] else "complete"
        ),
        "counts": counts,
    }
    if include_body:
        result.update(body=row.body, footer=email_sender.APP_DISCLAIMER, delivery_problem=_delivery_problem(db, row.sender))
        failures = select(RECIPIENT, User.email).outerjoin(User, RECIPIENT.user_id == User.id).where(
            RECIPIENT.announcement_id == row.id, RECIPIENT.status.in_((FAILED, UNCERTAIN)),
        )
        if failure_before_id:
            failures = failures.where(RECIPIENT.id < failure_before_id)
        page = db.execute(failures.order_by(RECIPIENT.id.desc()).limit(21)).all()
        result["delivery_issues"] = [
            {"id": delivery.id, "email": _snapshot_address(email, delivery.email_fingerprint), "status": delivery.status}
            for delivery, email in page[:20]
        ]
        result["next_failure_before_id"] = page[19][0].id if len(page) > 20 else None
        if row.audience == "single":
            result["recipient_email"] = _single_email(db, row.id)
    return result


def history(db: Session, before_id: int | None = None) -> list[dict]:
    query = select(EmailAnnouncement).order_by(EmailAnnouncement.id.desc()).limit(20)
    if before_id:
        query = query.where(EmailAnnouncement.id < before_id)
    return [view(db, row, include_body=False) for row in db.scalars(query)]


def create(db: Session, *, actor, user_id: int, subject, body, recipient_email=None) -> dict:
    subject = _content(subject, "Subject", MAX_SUBJECT)
    body = _content(body, "Message", MAX_BODY, multiline=True)
    audience = _eligible()
    if recipient_email is not None:
        if not isinstance(recipient_email, str) or len(recipient_email) > 254 or "@" not in recipient_email:
            raise PublicValidationError("Enter a registered recipient email address")
        audience = audience.where(func.lower(User.email) == recipient_email.strip().lower())
    check_rate_shared(user_id, "announcement_draft", max_calls=30, window_secs=3600)
    journal_id = admin_journal.begin(
        db, via=actor.via, action="create_email_announcement", actor_email=actor.email,
        grant_id=actor.grant_id, client_name=actor.client_name, target_type="email_announcement",
    )
    # Send at most one copy to a normalized address, including legacy case variants.
    recipients = {}
    for user_id, email in db.execute(audience.order_by(User.id)):
        recipients.setdefault(email.strip().lower(), user_id)
    row = EmailAnnouncement(
        subject=subject, body=body, sender=email_settings.sender_status(db)["from"] or "",
        audience="single" if recipient_email is not None else "all",
        recipient_count=len(recipients), created_at=_now(),
    )
    db.add(row)
    db.flush()
    db.add_all(RECIPIENT(
        announcement_id=row.id, user_id=user_id, email_fingerprint=_fingerprint(email), status=DRAFT
    ) for email, user_id in recipients.items())
    db.commit()
    admin_journal.finish(db, journal_id, outcome=admin_journal.OK, target_id=row.id,
                         after={"recipient_count": row.recipient_count, "audience": row.audience})
    return view(db, row)


def _body(row: EmailAnnouncement, to: str) -> str:
    url = email_sender.unsubscribe_url(to, "announcement")
    footer = f"\n\nManage email notifications or unsubscribe: {url}" if url else ""
    return f"{row.body}\n\n{email_sender.APP_DISCLAIMER}{footer}"


def test_email(db: Session, row: EmailAnnouncement, user: User, actor) -> None:
    status = email_settings.sender_status(db)
    if not status["configured"] or status["from"] != row.sender:
        raise PublicValidationError("Configure the previewed sender before sending a test")
    check_rate_shared(user.id, "announcement_test_email", max_calls=5, window_secs=3600)
    journal_id = admin_journal.begin(
        db, via=actor.via, action="test_email_announcement", actor_email=actor.email,
        grant_id=actor.grant_id, client_name=actor.client_name, target_type="email_announcement", target_id=row.id,
    )
    try:
        accepted = email_sender.send_email(user.email, f"[Test] {row.subject}", _body(row, user.email),
                                           headers=email_sender.list_unsubscribe_headers(user.email, "announcement"),
                                           expected_from=row.sender)
    except Exception:
        accepted = False
    admin_journal.finish(db, journal_id, outcome=admin_journal.OK if accepted else admin_journal.FAILED)
    if not accepted:
        raise PublicValidationError("The email provider did not confirm acceptance of the test")


def approval_payload(db: Session, announcement_id: int, retry: bool, expected_round: int) -> dict:
    row = get(db, announcement_id)
    if row.send_round != expected_round:
        raise PublicValidationError("Delivery status changed. Refresh the preview before approving")
    problem = _delivery_problem(db, row.sender)
    if problem:
        raise PublicValidationError(problem)
    if retry:
        counts = _counts(db, row.id)
        if not row.approved_at or counts[PENDING] or counts[SENDING] or not counts[FAILED]:
            raise PublicValidationError("Retry is available once sending finishes and at least one delivery failed")
        count = counts[FAILED]
    else:
        if row.approved_at:
            raise PublicValidationError("This announcement was already approved")
        count = row.recipient_count
    if not count:
        raise PublicValidationError("There are no eligible recipients in this preview")
    return {
        "announcement_id": row.id, "retry": retry, "send_round": row.send_round, "recipient_count": count,
        "subject": row.subject, "body": row.body, "sender": row.sender,
        "recipient_email": _single_email(db, row.id) if row.audience == "single" else None,
    }


def queue(db: Session, payload: dict) -> None:
    row = db.scalar(select(EmailAnnouncement).where(EmailAnnouncement.id == payload["announcement_id"]).with_for_update())
    if row is None or approval_payload(db, row.id, payload["retry"], payload["send_round"]) != payload:
        raise PublicValidationError("The approved draft or audience changed; preview it again")
    origin = FAILED if payload["retry"] else DRAFT
    # A conditional update also protects SQLite, where FOR UPDATE is omitted.
    if db.execute(update(EmailAnnouncement).where(
        EmailAnnouncement.id == row.id, EmailAnnouncement.send_round == payload["send_round"],
    ).values(approved_at=row.approved_at or _now(), send_round=row.send_round + 1)).rowcount != 1:
        raise PublicValidationError("This send was already approved")
    db.execute(update(RECIPIENT).where(RECIPIENT.announcement_id == row.id, RECIPIENT.status == origin)
               .values(status=PENDING, claimed_at=None))


def _deliver(db: Session, recipient: EmailAnnouncementRecipient) -> str:
    row = get(db, recipient.announcement_id)
    email = db.execute(_eligible().where(User.id == recipient.user_id)).first()
    if email is None or _fingerprint(email.email) != recipient.email_fingerprint:
        return SKIPPED
    if _delivery_problem(db, row.sender):
        return FAILED
    try:
        accepted = email_sender.send_email(email.email, row.subject, _body(row, email.email),
                                           headers=email_sender.list_unsubscribe_headers(email.email, "announcement"),
                                           expected_from=row.sender)
        return ACCEPTED if accepted else FAILED
    except HTTPStatusError as exc:
        # A rejected HTTP request can be retried. A conflict, timeout or service
        # error may have occurred after acceptance; don't risk sending it twice.
        code = exc.response.status_code
        return FAILED if 400 <= code < 500 and code not in (408, 409) else UNCERTAIN
    except (SMTPDataError, SMTPRecipientsRefused, SMTPSenderRefused):
        return FAILED
    except Exception:
        return UNCERTAIN


def dispatch(db: Session, *, limit: int = 100, pause: float = 0.6) -> bool:
    """Drain bounded work. A claimed delivery is never resent after interruption."""
    if os.getenv("APP_ENV", "").strip().lower() == "staging":
        return False
    stale = db.execute(update(RECIPIENT).where(
        RECIPIENT.status == SENDING, RECIPIENT.claimed_at < _now() - timedelta(minutes=15),
    ).values(status=UNCERTAIN)).rowcount
    db.commit()
    candidates = list(db.scalars(select(RECIPIENT.id).where(RECIPIENT.status == PENDING)
                                 .order_by(RECIPIENT.id).limit(limit)))
    deadline = monotonic() + 90
    processed = bool(stale)
    for recipient_id in candidates:
        if monotonic() >= deadline:
            break
        claimed = db.execute(update(RECIPIENT).where(RECIPIENT.id == recipient_id, RECIPIENT.status == PENDING)
                             .values(status=SENDING, claimed_at=_now())).rowcount
        db.commit()
        if not claimed:
            continue
        recipient = db.get(RECIPIENT, recipient_id)
        recipient.status = _deliver(db, recipient)
        db.commit()
        processed = True
        if pause:
            sleep(pause)
    return processed
