import os
import secrets
import hmac
import hashlib
import json
import base64
import time
from datetime import datetime, timedelta, timezone
from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import case
from sqlalchemy.orm import Session

from database import get_db
from scaffold.models import User
from scaffold.crypto import encryption_enabled, decrypt_user_key, set_current_key

_JWT_SECRET_DEFAULT = "dev-secret-change-me"
_is_test_env = os.getenv("E2E_TEST") == "1"

# Test mode relaxes security checks. Require explicit local configuration,
# including a separate opt-in for disposable tests of staging behavior.
if _is_test_env:
    app_env = os.getenv("APP_ENV")
    local_test = app_env in {"development", "test"}
    staging_fixture = app_env == "staging" and os.getenv("E2E_LOCAL_STAGING") == "1"
    if os.getenv("DOMAIN") or not (local_test or staging_fixture):
        raise RuntimeError("E2E_TEST=1 requires an explicit local test configuration with no DOMAIN.")

JWT_SECRET = os.getenv("JWT_SECRET", _JWT_SECRET_DEFAULT if _is_test_env else "")
if not _is_test_env:
    if not JWT_SECRET or JWT_SECRET == _JWT_SECRET_DEFAULT or len(JWT_SECRET) < 32:
        raise RuntimeError(
            "JWT_SECRET must be set to a cryptographically random value of at least "
            "32 characters. Generate one with: openssl rand -hex 32"
        )

# 30 days sliding window — long enough for installed PWAs to stay signed in.
# Server-set HttpOnly cookies are not subject to iOS Safari's 7-day cap.
JWT_EXPIRE_HOURS = 24 * 30
COOKIE_MAX_AGE = JWT_EXPIRE_HOURS * 3600
# Absolute ceiling regardless of sliding refreshes (90 days).
ABSOLUTE_SESSION_HOURS = 24 * 90


def get_admin_emails() -> set[str]:
    """Parse ADMIN_EMAIL env var (semicolon-delimited) into a set of lowercase emails."""
    raw = os.getenv("ADMIN_EMAIL", "")
    if not raw:
        return set()
    return {e.strip().lower() for e in raw.split(";") if e.strip()}


def cookie_secure() -> bool:
    """True when running behind HTTPS (production with DOMAIN set)."""
    return bool(os.getenv("DOMAIN"))


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_decode(s: str) -> bytes:
    padding = 4 - len(s) % 4
    return base64.urlsafe_b64decode(s + "=" * padding)


# What a token is *for*. A session token drives the app; a connector token
# drives the MCP server on behalf of an AI assistant the user has authorized.
# The two must never substitute for each other: a connector token that worked
# against /api/* would turn one leaked assistant credential into a full account
# session, admin endpoints included. Enforced in both directions —
# get_current_user below rejects anything that is not a session token, and the
# MCP dependency rejects anything that is not a connector token.
#
# Session tokens minted before this claim existed carry no "typ" at all, so
# absent reads as SESSION and nobody is signed out by the upgrade.
TOKEN_TYPE_SESSION = "session"
TOKEN_TYPE_MCP = "mcp"


def sign_jwt(payload: dict) -> str:
    """Sign a payload with the app's HMAC secret. No opinion about its claims."""
    header = _b64url_encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    body = _b64url_encode(json.dumps(payload).encode())
    sig_input = f"{header}.{body}".encode()
    signature = _b64url_encode(hmac.new(JWT_SECRET.encode(), sig_input, hashlib.sha256).digest())
    return f"{header}.{body}.{signature}"


def _address_tag(user_id: int, email: str) -> str:
    return hmac.new(JWT_SECRET.encode(), f"verified:{user_id}:{email}".encode(), hashlib.sha256).hexdigest()


def create_token(user_id: int, session_version: int = 0, siat: int | None = None, *,
                 sid: str | None = None, verified_email: str | None = None) -> str:
    """Mint a signed session JWT.

    siat (session-issued-at) is set on first login and carried forward unchanged
    on every sliding refresh, enforcing an absolute session ceiling.
    sid identifies the session lineage: minted fresh at login and
    carried forward on refresh, so a local sign-out can invalidate
    exactly this session (see invalidate_session_lineage) without
    touching the user's other sessions. siat alone cannot do that —
    it has second resolution, and a same-second re-login would
    inherit the dead lineage.
    """
    now = datetime.now(timezone.utc)
    exp = now + timedelta(hours=JWT_EXPIRE_HOURS)
    return sign_jwt({
        "sub": str(user_id),
        "exp": int(exp.timestamp()),
        "sv": int(session_version),
        "siat": siat if siat is not None else int(now.timestamp()),
        "sid": sid if sid is not None else secrets.token_hex(8),
        "typ": TOKEN_TYPE_SESSION,
        **({"verified_address": _address_tag(user_id, verified_email)} if verified_email else {}),
    })


def decode_jwt(token: str) -> dict:
    """Verify signature and expiry. Says nothing about what the token is for.

    Callers that act on a token MUST check its "typ" — see token_type(). This
    is the raw form because the middleware needs the subject of *either* kind
    to put the right encryption key in context.
    """
    parts = token.split(".")
    if len(parts) != 3:
        raise ValueError("bad token")
    sig_input = f"{parts[0]}.{parts[1]}".encode()
    expected = hmac.new(JWT_SECRET.encode(), sig_input, hashlib.sha256).digest()
    actual = _b64url_decode(parts[2])
    if not hmac.compare_digest(expected, actual):
        raise ValueError("bad signature")
    payload = json.loads(_b64url_decode(parts[1]))
    if payload.get("exp", 0) < time.time():
        raise ValueError("expired")
    return payload


def token_type(payload: dict) -> str:
    """The token's purpose, treating a missing claim as a session token."""
    return payload.get("typ") or TOKEN_TYPE_SESSION


# Retained under its old name: main.py's middleware imports it, and there it
# genuinely wants either kind.
_decode_token = decode_jwt


def set_session_cookies(response, token: str, *, max_age: int = COOKIE_MAX_AGE) -> None:
    """Set the HttpOnly session cookie and a non-HttpOnly auth hint readable by JS."""
    secure = cookie_secure()
    response.set_cookie(
        key="session",
        value=token,
        max_age=max_age,
        httponly=True,
        secure=secure,
        samesite="lax",
        path="/",
    )
    response.set_cookie(
        key="auth_hint",
        value="1",
        max_age=max_age,
        httponly=False,
        secure=secure,
        samesite="lax",
        path="/",
    )


def clear_session_cookies(response) -> None:
    """Clear both auth cookies."""
    response.delete_cookie(key="session", path="/", httponly=True, samesite="lax")
    response.delete_cookie(key="auth_hint", path="/", httponly=False, samesite="lax")


def _token_from_request(request: Request) -> str | None:
    """Extract the JWT from the session cookie, or an Authorization: Bearer header.

    The cookie is the web path and keeps precedence: it is HttpOnly, so script
    on the page cannot read it, which is the stronger option wherever cookies
    work at all. A native shell cannot use it — its WebView origin is not the
    server's, so the cookie is never attached — and presents a Bearer token
    instead. The browser never sends that header, so this does not change any
    existing request.
    """
    cookie_token = request.cookies.get("session")
    if cookie_token:
        return cookie_token

    header = request.headers.get("Authorization", "")
    scheme, _, credential = header.partition(" ")
    if scheme.lower() == "bearer" and credential.strip():
        return credential.strip()

    return None


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def session_lineage(payload: dict) -> str | None:
    """The lineage id of a session token.

    Modern tokens carry it as their sid claim. A token minted before
    the claim existed gets a deterministic id derived from its
    account and siat: every descendant of that token (refresh
    carries siat forward) derives the same id, so the whole legacy
    lineage is one lineage for invalidation, and refresh stamps the
    derived id into the re-issued token as its sid. A token with
    neither claim predates the absolute session ceiling as well and
    has no lineage; its next refresh mints a modern one."""
    sid = payload.get("sid")
    if sid:
        return str(sid)
    siat = int(payload.get("siat", 0) or 0)
    sub = payload.get("sub")
    if siat and sub:
        # Every claim that distinguishes one sign-in from another is
        # in the derivation, so two legacy sessions share a lineage
        # only when their claims are identical — and identical claims
        # sign to the identical token, which is one session by
        # definition. Refresh carries each of these forward, so the
        # whole descendant family derives the same id.
        basis = ":".join([
            str(sub), str(siat), str(payload.get("sv", 0)),
            str(payload.get("verified_address", "")),
        ])
        digest = hmac.new(
            JWT_SECRET.encode(), f"legacy-session:{basis}".encode(), hashlib.sha256,
        ).hexdigest()
        return f"lg-{digest[:24]}"
    return None


def invalidate_session_lineage(db: Session, user_id: int, sid: str, expires_at: datetime) -> None:
    """Record a local sign-out of one session lineage (user + sid).

    Local logout only clears cookies; this is the server-side half
    that makes the sign-out authoritative: any later presentation of
    a token from this lineage — a refresh still in flight in another
    tab, a cookie rewritten after the clear — is rejected until the
    lineage's absolute expiry. Other lineages of the same user are
    untouched."""
    from scaffold.models import InvalidatedSession
    now_utc = datetime.now(timezone.utc)
    db.query(InvalidatedSession).filter(
        InvalidatedSession.user_id == user_id,
        InvalidatedSession.expires_at <= now_utc,
    ).delete(synchronize_session=False)
    # One atomic upsert: concurrent duplicate sign-outs of the same
    # lineage race to the same row, and the row keeps the LATER of
    # the two expiries, so a replayed older logout cannot shorten
    # an invalidation.
    if db.bind is not None and db.bind.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as dialect_insert
    else:
        from sqlalchemy.dialects.sqlite import insert as dialect_insert
    stmt = dialect_insert(InvalidatedSession).values(
        user_id=user_id, sid=sid, expires_at=expires_at,
    )
    stmt = stmt.on_conflict_do_update(
        index_elements=["user_id", "sid"],
        set_={"expires_at": case(
            (stmt.excluded.expires_at > InvalidatedSession.expires_at, stmt.excluded.expires_at),
            else_=InvalidatedSession.expires_at,
        )},
    )
    db.execute(stmt)
    db.commit()


def session_lineage_invalidated(db: Session, user_id: int, sid: str) -> bool:
    from scaffold.models import InvalidatedSession
    row = db.get(InvalidatedSession, (user_id, sid))
    return bool(row and _aware(row.expires_at) > datetime.now(timezone.utc))


def prune_invalidated_sessions(db: Session) -> int:
    """Drop every expired invalidation row, for every user.

    Rows are self-expiring (each lives until its lineage's absolute
    ceiling); this is the global half of the bound, run by the
    nightly cleanup, so users who never sign out again do not leave
    rows behind forever. A live row is never removed: forgetting one
    would resurrect its session."""
    from scaffold.models import InvalidatedSession
    removed = db.query(InvalidatedSession).filter(
        InvalidatedSession.expires_at <= datetime.now(timezone.utc),
    ).delete(synchronize_session=False)
    db.commit()
    return removed


class SessionRejected(HTTPException):
    """A presented session credential was rejected (revoked, expired, or
    not a session at all). Distinct from a plain 401 so the app's handler
    can tell the browser to drop both session cookies: without that, the
    readable auth_hint outlives the dead session and the sign-in page
    bounces the user straight back to the page that just rejected them."""


def get_session_user(request: Request, db: Session) -> User:
    """Authenticate a session without loading its financial encryption key."""
    token = _token_from_request(request)
    if not token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Not authenticated")
    try:
        payload = decode_jwt(token)
        user_id = int(payload["sub"])
        token_sv = int(payload.get("sv", 0))
        siat = int(payload.get("siat", 0))
    except (ValueError, KeyError):
        raise SessionRejected(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token") from None
    # A connector token authorizes an AI assistant against its MCP resource and nothing
    # else. Presented here it is not a weaker session, it is the wrong
    # credential entirely.
    if token_type(payload) != TOKEN_TYPE_SESSION:
        raise SessionRejected(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token")
    if siat and time.time() - siat > ABSOLUTE_SESSION_HOURS * 3600:
        raise SessionRejected(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session expired — please log in again")
    user = db.get(User, user_id)
    from scaffold.reviewers import allowed_identity
    if not allowed_identity(db, user):
        raise SessionRejected(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")
    # "Sign out everywhere" bumps session_version, invalidating older tokens.
    if token_sv != int(user.session_version):
        raise SessionRejected(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session revoked")
    # A local sign-out invalidates just this lineage (see
    # invalidate_session_lineage): the same refusal, scoped to the
    # session that was signed out.
    lineage = session_lineage(payload)
    # The complete validated session context, stashed for handlers
    # (refresh) so nothing downstream decodes the token a second
    # time or re-derives any of it with a fallback.
    request.state.session_lineage = lineage
    request.state.session_siat = siat or None
    request.state.session_review_pair = "review_pair" in payload
    if lineage and session_lineage_invalidated(db, user_id, lineage):
        raise SessionRejected(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session revoked")
    if "review_pair" in payload:
        from scaffold.staging_review import check_session
        try:
            check_session(db, user, payload["review_pair"])
        except ValueError:
            raise SessionRejected(401, "Review session expired or revoked") from None
    # Older sessions and alternative sign-in methods carry no verification.
    request.state.verified_email = (
        user.email if payload.get("verified_address") == _address_tag(user.id, user.email) else None
    )
    return user


def get_current_user(request: Request, db: Session = Depends(get_db)) -> User:
    user = get_session_user(request, db)
    from scaffold.reviewers import identity, restrict_request
    if identity(user):
        restrict_request(db, user, request.url.path, request.method)
        return user
    from scaffold.test_users import identity as test_user_identity, restrict_request as restrict_test_user
    if test_user_identity(user):
        restrict_test_user(db, user, request.url.path, request.method)
        return user
    # Refresh admin flag on every request so env changes take effect immediately
    is_admin = user.email.lower() in get_admin_emails()
    if bool(user.is_admin) != is_admin:
        user.is_admin = is_admin
        db.commit()
    from scaffold.web_test_accounts import financial_user
    active = financial_user(request, db, user)
    if active is not None:
        if encryption_enabled() and active.encrypted_key:
            set_current_key(decrypt_user_key(active.encrypted_key))
        else:
            set_current_key(None)
        return active
    from scaffold.synthetic_accounts import requires_synthetic
    if requires_synthetic() and request.url.path == '/api/me' and request.method == 'DELETE':
        raise HTTPException(403, 'Account deletion is unavailable in fictional staging workspaces.')
    if encryption_enabled() and user.encrypted_key:
        set_current_key(decrypt_user_key(user.encrypted_key))
    else:
        set_current_key(None)
    return user


def get_admin_user(user: User = Depends(get_current_user)) -> User:
    """Verify the authenticated user has the is_admin flag (set on login from ADMIN_EMAIL)."""
    if not user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


def get_content_admin_user(user: User = Depends(get_current_user)) -> User:
    """Admins and users with is_content_admin=1 can edit grant-program content."""
    if not (user.is_admin or user.is_content_admin):
        raise HTTPException(status_code=403, detail="Content admin access required")
    return user
