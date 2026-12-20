"""Resend sender identity stored separately in each deployment database."""
import os
from email.headerregistry import Address
from email.utils import parseaddr

from email_validator import EmailNotValidError, validate_email
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from database import SessionLocal
from scaffold.models import SystemSettings
from scaffold.errors import PublicValidationError

KEY = "email:resend_from"
MAX_DISPLAY_NAME = 80
MAX_EMAIL_ADDRESS = 254


class SenderChanged(PublicValidationError):
    """The sender changed after it was loaded for editing or approval."""


def provider_name() -> str:
    return "smtp" if os.getenv("EMAIL_PROVIDER", "resend").lower() == "smtp" else "resend"


def _saved_from(db: Session) -> str | None:
    return db.scalar(select(SystemSettings.value).where(SystemSettings.key == KEY))


def _effective_from(saved: str | None) -> str:
    return saved if saved is not None else os.getenv("RESEND_FROM", "")


def resend_from() -> str:
    with SessionLocal() as db:
        return _effective_from(_saved_from(db))


def sender_status(db: Session) -> dict:
    provider = provider_name()
    if provider == "resend":
        saved = _saved_from(db)
        sender = _effective_from(saved)
        credential_configured = bool(os.getenv("RESEND_API_KEY"))
        source = "admin" if saved is not None else "deployment" if sender else "unset"
    else:
        sender = os.getenv("SMTP_FROM", "")
        credential_configured = bool(os.getenv("SMTP_HOST"))
        source = "deployment" if sender else "unset"

    name, separator, address = sender.rpartition(" <")
    if separator and address.endswith(">"):
        # Keep the display name from legacy values such as Equity (Staging)
        # while decoding quoted display names written by Address.
        if name.startswith('"'):
            name, _ = parseaddr(sender)
        address = address[:-1]
    else:
        name, address = "", sender
    return {
        "environment": os.getenv("APP_ENV", "production"),
        "provider": provider,
        "from": sender,
        "display_name": name,
        "email_address": address,
        "source": source,
        "configured": bool(sender and credential_configured),
    }


def validate_sender(display_name: str, email_address: str) -> str:
    if provider_name() != "resend":
        raise PublicValidationError("Sender editing is available when Resend is the active email provider.")
    if (not isinstance(display_name, str) or len(display_name) > MAX_DISPLAY_NAME
            or any(not char.isprintable() or char in '<>"\\' for char in display_name)):
        raise PublicValidationError("Enter a display name of up to 80 characters without angle brackets, quotes, or backslashes.")
    if (not isinstance(email_address, str) or len(email_address) > MAX_EMAIL_ADDRESS
            or not email_address.isprintable()):
        raise PublicValidationError("Enter one valid sender email address.")
    try:
        address = validate_email(email_address.strip(), check_deliverability=False, allow_smtputf8=False).ascii_email
    except EmailNotValidError:
        raise PublicValidationError("Enter one valid sender email address.") from None
    name = display_name.strip()
    return str(Address(display_name=name, addr_spec=address))


def set_sender(db: Session, display_name: str, email_address: str, *, expected_from: str) -> tuple[dict, dict]:
    """Stage a validated write in the caller's transaction."""
    sender = validate_sender(display_name, email_address)
    saved = _saved_from(db)
    current = _effective_from(saved)
    if expected_from != current:
        raise SenderChanged("The email sender changed. Reload the current sender and try again.")

    if saved is None:
        insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
        statement = insert(SystemSettings).values(key=KEY, value=sender).on_conflict_do_nothing(index_elements=["key"])
    else:
        statement = (update(SystemSettings).where(SystemSettings.key == KEY, SystemSettings.value == saved)
                     .values(value=sender))
    if not db.execute(statement).rowcount:
        raise SenderChanged("The email sender changed. Reload the current sender and try again.")
    return {"resend_from": current}, {"resend_from": sender}
