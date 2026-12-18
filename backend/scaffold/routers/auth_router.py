import os
from datetime import datetime, timezone
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from database import get_db
from scaffold.providers.auth.oidc import ProviderUnavailable
from scaffold.models import User, BlockedEmail, EmailPreference
from scaffold.auth import create_token, get_admin_emails, set_session_cookies, clear_session_cookies, get_current_user
from scaffold.crypto import encryption_enabled, provision_user_key
import logging

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/auth", tags=["auth"])


def _allowed_redirect_origins() -> list[str]:
    domain = os.getenv("DOMAIN", "")
    if domain:
        return [f"https://{domain}"]
    return ["http://localhost", "http://127.0.0.1"]


def _validate_redirect_uri(redirect_uri: str) -> None:
    """Reject redirect_uri values that don't match the server's known origins.

    Skip in E2E_TEST so tests can pass any URI; in production, only the
    registered DOMAIN is accepted; in local dev, only localhost is accepted.
    """
    if os.getenv("E2E_TEST") == "1":
        return
    try:
        parsed = urlparse(redirect_uri)
        origin = f"{parsed.scheme}://{parsed.hostname}"
        if parsed.port:
            origin += f":{parsed.port}"
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid redirect_uri") from None
    if os.getenv("DOMAIN"):
        # Production: exact scheme+hostname+port match against the registered domain
        allowed = _allowed_redirect_origins()
        if origin not in allowed:
            raise HTTPException(status_code=400, detail="redirect_uri not allowed")
    else:
        # Dev: allow any port on localhost / 127.0.0.1 only
        if parsed.hostname not in ("localhost", "127.0.0.1"):
            raise HTTPException(status_code=400, detail="redirect_uri not allowed")


def _notify_admin_new_user(user: User, db: Session):
    """Send admin email + check milestone (best-effort, never blocks login)."""
    try:
        from scaffold.notifications import send_admin_new_user_notification, check_user_milestone
        send_admin_new_user_notification(user)
        check_user_milestone(db)
    except Exception:
        logger.exception("Failed to send admin notification for new user")



def _ensure_user_key(user, db) -> None:
    """Give a pre-encryption account a data key on login.

    Accounts created before KEY_ENCRYPTION_KEY was set have encrypted_key NULL.
    Encrypted columns now fail closed, so such a user could not write at all;
    minting the key at login is the one point where the account is in hand and
    a commit is already happening. Rows already stored in plaintext stay
    readable — they carry no $ENC$ prefix, so the decorators pass them through.
    """
    if encryption_enabled() and not user.encrypted_key:
        key = provision_user_key(db.connection())
        db.query(User).filter(User.id == user.id, User.encrypted_key.is_(None)).update(
            {User.encrypted_key: key}, synchronize_session=False,
        )
        db.commit()


def _upsert_user(identity, db: Session) -> User:
    """Create or update a User from a provider UserIdentity. Returns the user."""
    from scaffold.reviewers import PROVIDER
    if identity.provider_name == PROVIDER:
        raise HTTPException(403, 'Directory reviewer identities cannot use an external sign-in provider')
    if not identity.email_verified:
        raise HTTPException(status_code=403, detail="Email address is not verified by the identity provider")
    email = identity.email
    check_email = email.lower()

    blocked = db.query(BlockedEmail).filter(BlockedEmail.email == check_email).first()
    if blocked:
        raise HTTPException(status_code=403, detail="Account blocked")

    user = db.query(User).filter(
        User.provider_name == identity.provider_name,
        User.google_id == identity.provider_sub,
    ).first()
    if not user:
        user = User(
            email=email,
            provider_name=identity.provider_name,
            google_id=identity.provider_sub,
            name=identity.name,
            picture=identity.picture,
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        # New users choose notification channels after seeing their first useful result
        db.add(EmailPreference(user_id=user.id, enabled=0))
        db.commit()
        _notify_admin_new_user(user, db)
    else:
        user.email = email
        user.name = identity.name
        user.picture = identity.picture
        db.commit()

    _ensure_user_key(user, db)

    user.is_admin = int(user.email.lower() in get_admin_emails())
    user.last_login = datetime.now(timezone.utc)
    db.commit()
    return user


# ── OIDC provider list ──────────────────────────────────────────────────────────

@router.get("/providers")
def list_providers():
    """Return the list of configured OIDC providers for the login page."""
    from scaffold.providers.auth import get_providers
    return [{"name": p.config.name, "label": p.config.label} for p in get_providers()]


# ── PKCE flow ───────────────────────────────────────────────────────────────────

def _provider_error(provider: str, exc: Exception, *, exchange: bool = False) -> HTTPException:
    # Never log the exception message, URL, token or upstream response body.
    cause = type(exc).__name__
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        cause = f"HTTP {status}"
        if exchange and exc.request.method == "POST" and 400 <= status < 500 and status != 429:
            logger.warning("Sign-in rejected by provider %r (%s)", provider, cause)
            return HTTPException(401, "Authentication failed")
    logger.warning("Sign-in provider %r unavailable (%s)", provider, cause)
    return HTTPException(503, "Sign-in provider unavailable. Try again later.")


@router.get("/login")
def login_start(provider: str, code_challenge: str, redirect_uri: str, state: str, request: Request):
    """Return the IdP authorization URL for the given provider."""
    _validate_redirect_uri(redirect_uri)
    from scaffold.providers.auth import get_provider
    try:
        p = get_provider(provider)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    try:
        return {"authorization_url": p.get_authorization_url(state, code_challenge, redirect_uri)}
    except (ProviderUnavailable, httpx.HTTPError) as exc:
        raise _provider_error(p.config.name, exc) from None


class CallbackRequest(BaseModel):
    provider: str
    code: str
    code_verifier: str
    redirect_uri: str
    # Cookie-less clients (a native shell, whose WebView origin is not the
    # server's) ask for the JWT in the response body instead. Opting in rather
    # than always returning it keeps the token out of reach of script on the
    # web app, which has the HttpOnly cookie and never needs to read one.
    return_token: bool = False


@router.post("/callback")
def auth_callback(body: CallbackRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """Exchange PKCE authorization code for a JWT; set it as an HttpOnly session cookie."""
    from scaffold.rate_limit import check_rate_ip_shared
    from scaffold.client_ip import client_ip as _client_ip
    client_ip = _client_ip(request)
    # Every sign-in lands here, and an office leaves through one address, so
    # this budget is shared by everyone on it. At 20 the twenty-first colleague
    # to sign in within the window simply could not log in — on a campus network
    # the morning after the app is shared around, that is everyone. The server
    # cost is one token exchange with the IdP, and the real protection against
    # replaying a code is that it is single-use and PKCE-bound, not this.
    check_rate_ip_shared(client_ip, "auth_callback", max_calls=300, window_secs=900)
    _validate_redirect_uri(body.redirect_uri)
    from scaffold.providers.auth import get_provider
    from scaffold.providers.auth.base import UserIdentity
    try:
        p = get_provider(body.provider)
        identity: UserIdentity = p.exchange_code(body.code, body.code_verifier, body.redirect_uri)
    except (ProviderUnavailable, httpx.HTTPError) as exc:
        raise _provider_error(p.config.name, exc, exchange=True) from None
    except ValueError:
        logger.warning("Sign-in rejected for provider %r", body.provider[:80])
        raise HTTPException(status_code=401, detail="Authentication failed") from None
    user = _upsert_user(identity, db)
    token = create_token(user.id, user.session_version, verified_email=identity.email)
    set_session_cookies(response, token)
    if body.return_token:
        return {"ok": True, "access_token": token, "account_id": user.id}
    # The web caller gets no token, but it does get the ID of the
    # account this exchange authenticated: a caller establishing
    # ownership (the trial carryover) must bind to the account the
    # callback itself authenticated, never to whoever owns the shared
    # session cookie by the time a later /api/me happens to run.
    return {"ok": True, "account_id": user.id}


@router.post("/logout")
def logout(request: Request, response: Response, db: Session = Depends(get_db)):
    """Clear the session cookie, and invalidate the presented session
    lineage server-side. The clear alone is not authoritative: a
    refresh in flight in another tab of this browser can rewrite the
    shared cookie after it, and a tab opened mid-sign-out can start
    one. With the lineage recorded, any later presentation of this
    session is refused until its absolute expiry. Other sessions of
    the same user (other devices) are unaffected. A request without
    a readable session simply clears; a request whose invalidation
    cannot be committed fails with a 500 and clears nothing, so the
    caller keeps its live session and can retry."""
    from scaffold.auth import _decode_token, _token_from_request, invalidate_session_lineage, session_lineage, token_type, TOKEN_TYPE_SESSION, ABSOLUTE_SESSION_HOURS
    token = _token_from_request(request)
    lineage = None
    user_id = None
    ceiling = None
    if token:
        try:
            payload = _decode_token(token)
        except Exception:
            payload = None
        if payload is not None and token_type(payload) == TOKEN_TYPE_SESSION and "review_pair" not in payload:
            lineage = session_lineage(payload)
            if lineage is not None:
                user_id = int(payload["sub"])
                siat = int(payload.get("siat", 0))
                # The lineage can be presented until the session's
                # absolute ceiling (or this token's own expiry when
                # it carries no siat).
                ceiling = siat + ABSOLUTE_SESSION_HOURS * 3600 if siat else int(payload["exp"])
    if lineage is not None:
        # The account behind a signed token may already be gone:
        # its sessions die with it, so there is nothing to record
        # and the sign-out simply completes. (Checked explicitly so
        # the behavior does not depend on the database enforcing
        # the foreign key.)
        from scaffold.models import User as UserModel
        if db.get(UserModel, user_id) is None:
            lineage = None
    if lineage is not None:
        # A real session's sign-out is only complete once the
        # invalidation is committed. A failure here must not be
        # masked as success: the caller keeps its (still valid)
        # session and can retry, rather than being told it signed
        # out while its cookie can still be rewritten back to life.
        try:
            invalidate_session_lineage(
                db, user_id, lineage,
                datetime.fromtimestamp(ceiling, tz=timezone.utc),
            )
        except IntegrityError:
            db.rollback()
            # The account was erased between the check above and
            # the write: same conclusion — nothing left to
            # invalidate. Any other integrity failure is a real
            # persistence failure, handled below.
            from scaffold.models import User as UserModel
            if db.get(UserModel, user_id) is not None:
                raise HTTPException(
                    status_code=500,
                    detail="Sign-out could not be completed. Please try again.",
                ) from None
        except Exception:
            db.rollback()
            raise HTTPException(
                status_code=500,
                detail="Sign-out could not be completed. Please try again.",
            ) from None
    clear_session_cookies(response)
    return {"ok": True}


@router.post("/refresh")
def refresh(request: Request, response: Response, user: User = Depends(get_current_user)):
    """Re-issue the session cookie with a fresh expiry. Sliding-session refresh:
    the frontend calls this on app mount and on visibility change so active
    users effectively never get logged out, while genuinely inactive sessions
    still expire after the cookie max_age.

    siat (session-issued-at) is carried forward unchanged so the absolute
    session ceiling is enforced regardless of how many times the token is refreshed.

    Everything about the presented session — its lineage, its
    absolute start, and whether it is a fixed-duration review-pair
    cookie — comes from the single decode authentication already
    performed (request.state), never from a second decode here: a
    second read could disagree with the validated one, and a failed
    one would silently mint a different lineage.
    """
    # A paired review cookie has a fixed short lifetime and live grant
    # check. Never turn it into an ordinary sliding session.
    if getattr(request.state, "session_review_pair", False):
        return {"ok": True}
    set_session_cookies(response, create_token(
        user.id, user.session_version,
        siat=getattr(request.state, "session_siat", None),
        sid=getattr(request.state, "session_lineage", None),
        verified_email=request.state.verified_email,
    ))
    return {"ok": True}


@router.post("/logout-everywhere")
def logout_everywhere(
    response: Response,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Invalidate every outstanding session for this user by bumping
    session_version. The current cookie is also cleared."""
    user.session_version = int(user.session_version) + 1
    db.commit()
    clear_session_cookies(response)
    return {"ok": True}


# E2E/test-only endpoint: creates or updates a user without going through any IdP.
# Respects all real login logic (blocked email check, admin flag, last_login).
if os.getenv("E2E_TEST") == "1":
    class TestLoginRequest(BaseModel):
        email: str
        name: str = "Test User"

    @router.post("/test-login")
    def test_login(body: TestLoginRequest, response: Response, db: Session = Depends(get_db)):
        """Create/update a user and set the session cookie. No Bearer token returned."""
        if os.getenv("DOMAIN") or os.getenv("APP_ENV") == "production":
            raise HTTPException(status_code=403, detail="Not available in production")
        from sqlalchemy.exc import IntegrityError
        blocked = db.query(BlockedEmail).filter(BlockedEmail.email == body.email.lower()).first()
        if blocked:
            raise HTTPException(status_code=403, detail="Account blocked")
        is_new = False
        # Retry loop handles the race where two workers simultaneously try to create
        # the same user (admin@e2e.test). On IntegrityError the loser rolls back and
        # re-fetches the row the winner just committed.
        for _attempt in range(3):
            user = db.query(User).filter(User.email == body.email).first()
            if not user:
                try:
                    user = User(
                        email=body.email,
                        provider_name="test",
                        google_id=f"test-{body.email}",
                        name=body.name,
                    )
                    db.add(user)
                    db.flush()  # raises IntegrityError if concurrent worker won the race
                    db.add(EmailPreference(user_id=user.id, enabled=0))
                    is_new = True
                except IntegrityError:
                    db.rollback()
                    is_new = False
                    continue  # re-query on next iteration
            break
        _ensure_user_key(user, db)
        admin_emails = get_admin_emails()
        user.is_admin = int(body.email.lower() in {e.lower() for e in admin_emails})
        user.last_login = datetime.now(timezone.utc)
        db.commit()
        if is_new:
            _notify_admin_new_user(user, db)
        set_session_cookies(response, create_token(user.id, user.session_version, verified_email=body.email))
        return {"ok": True}
