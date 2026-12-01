"""Resend (https://resend.com) email provider."""
import logging
import os

import httpx

from scaffold.email_settings import resend_from

logger = logging.getLogger(__name__)

RESEND_API_URL = "https://api.resend.com/emails"


class ResendEmailProvider:
    def __init__(self):
        self._api_key = os.getenv("RESEND_API_KEY", "")
        self._from_addr = resend_from() if self._api_key else ""

    def is_configured(self) -> bool:
        return bool(self._api_key and self._from_addr)

    @property
    def from_address(self) -> str:
        return self._from_addr

    def send(self, to: str, subject: str, text: str, html: str | None = None, *, headers: dict[str, str] | None = None) -> bool:
        if not self.is_configured():
            logger.warning("Resend API key or sender is missing, skipping email")
            return False

        payload: dict = {"from": self._from_addr, "to": [to], "subject": subject, "text": text}
        if html:
            payload["html"] = html
        if headers:
            payload["headers"] = headers

        try:
            resp = httpx.post(
                RESEND_API_URL,
                json=payload,
                headers={"Authorization": f"Bearer {self._api_key}"},
                timeout=10,
            )
            resp.raise_for_status()
            return True
        except httpx.HTTPStatusError as e:
            detail = e.response.text
            logger.error("Resend HTTP error %s: %s", e.response.status_code, detail)
            raise httpx.HTTPStatusError(
                f"{e} — Resend response: {detail}",
                request=e.request,
                response=e.response,
            ) from e
        except Exception:
            logger.exception("Failed to send email to %s via Resend", to)
            raise
