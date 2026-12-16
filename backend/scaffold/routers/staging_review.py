"""Pair a normal staging browser via an authorized MCP connection."""
from html import escape
import hmac
import os
import time

from fastapi import APIRouter, Depends, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlalchemy.orm import Session

from database import get_db
from scaffold import staging_review
from scaffold.auth import cookie_secure, decode_jwt, set_session_cookies
from scaffold.client_ip import client_ip
from scaffold.rate_limit import check_rate_ip_shared
from scaffold.routers.test_users import page, NO_STORE
from scaffold.synthetic_accounts import is_staging

router = APIRouter(tags=["Staging browser review"])
COOKIE = "staging_review_browser"


def _local_ui_test():
    return (os.getenv("E2E_TEST") == "1" and os.getenv("E2E_LOCAL_STAGING") == "1"
            and os.getenv("APP_ENV") == "staging" and not os.getenv("DOMAIN"))


def _require_staging():
    if not is_staging() and not _local_ui_test():
        raise HTTPException(404, "Not available")


def _body(pair, message=""):
    status = f'<p role="status">{escape(message)}</p>' if message else ""
    return page("Staging review browser", (
        '<p class="review-pair-copy">FICTIONAL DATA ONLY. Use a separate, signed-out browser. No password or sign-in token is needed.</p>'
        '<p class="review-pair-copy">Give this public pairing ID to your authorized staging review MCP connection. '
        'It cannot sign in on its own. After the connection approves the ID, continue in this same browser.</p>'
        f'<p>Browser pairing ID: <code class="review-pair-id">{escape(pair)}</code></p>'
        + status
        + '<form method="post">'
        f'<input type="hidden" name="pairing_id" value="{escape(pair, quote=True)}">'
        '<button type="submit">Continue to fictional account</button></form>'
    ))


@router.get(staging_review.LOGIN_PATH, response_class=HTMLResponse)
def start(request: Request):
    _require_staging()
    check_rate_ip_shared(client_ip(request), "staging_review_start", 120, 900)
    if request.cookies.get("session"):
        return HTMLResponse(page("Staging review browser", '<p role="status">Open a separate signed-out browser or sign out before pairing. Your existing session was not changed.</p>'), status_code=409, headers=NO_STORE)
    # A fresh GET starts a new browser challenge. The server writes no DB row
    # until a scoped MCP grant authorizes it. The secret never enters HTML.
    secret = staging_review.browser_secret()
    response = HTMLResponse(_body(staging_review.pair_id(secret)), headers=NO_STORE)
    response.set_cookie(COOKIE, secret, secure=cookie_secure(), httponly=True, samesite="strict",
                        path=staging_review.LOGIN_PATH, max_age=staging_review.BROWSER_TTL_SECONDS)
    return response


@router.post(staging_review.LOGIN_PATH)
def finish(request: Request, pairing_id: str = Form(..., max_length=64), db: Session = Depends(get_db)):
    _require_staging()
    check_rate_ip_shared(client_ip(request), "staging_review_finish", 120, 900)
    secret = request.cookies.get(COOKIE)
    # Strict cookie alone doesn't defend against cross-origin same-site posts.
    # A normal HTTPS form POST carries this exact origin.
    origin = f"{request.url.scheme}://{request.url.netloc}" if _local_ui_test() else "https://staging.epic-stocks.com"
    if (request.headers.get("origin") != origin or request.cookies.get("session")
            or not staging_review.valid_browser_secret(secret) or not pairing_id.isascii()
            or not hmac.compare_digest(staging_review.pair_id(secret), pairing_id)):
        raise HTTPException(403, "This browser pairing could not be verified.")
    try:
        token = staging_review.redeem(db, pairing_id)
    except ValueError as exc:
        db.rollback()
        return HTMLResponse(_body(pairing_id, str(exc)), status_code=409, headers=NO_STORE)
    response = RedirectResponse("/", status_code=303, headers=NO_STORE)
    set_session_cookies(response, token, max_age=max(0, int(decode_jwt(token)["exp"] - time.time())))
    response.delete_cookie(COOKIE, path=staging_review.LOGIN_PATH, secure=cookie_secure(), httponly=True, samesite="strict")
    return response
