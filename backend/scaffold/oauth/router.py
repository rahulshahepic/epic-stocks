"""The authorization server's HTTP surface.

Discovery, dynamic client registration, authorize + consent, token, revoke,
and the small session-authenticated API the Settings page uses to list and cut
connections.

Rate limiting note, because it is the opposite of the usual advice here: the
token and registration endpoints are called by OpenAI's and Anthropic's
*backends*, not by the user's browser. Every user of this deployment therefore
arrives at them from the same handful of provider egress addresses. A tight
IP-keyed limit would collapse all of them into one bucket and lock everyone out
— the same failure the anonymous-budget rule warns about, one step further
along. So the limits here are flood guards only, and the real bounds are the
row quota on grants, the exact redirect matching, and the nightly prune in
scaffold/oauth/cleanup.py.
"""
import hashlib
import hmac
import logging
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlencode, urlparse

from fastapi import APIRouter, Depends, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import update
from sqlalchemy.orm import Session

from database import get_db
from scaffold.auth import (
    JWT_SECRET, _token_from_request, clear_session_cookies, decode_jwt, get_admin_emails,
    get_current_user, get_session_user, sign_jwt, token_type,
)
from scaffold.client_ip import client_ip
from scaffold.models import User
from scaffold.quota import ROW_QUOTAS
from scaffold import quota
from scaffold.rate_limit import check_rate_ip_shared
from . import consent as consent_page
from . import scopes as scope_defs
from .clients import (
    MAX_CLIENT_NAME_LEN, MAX_REDIRECT_URIS, RegistrationError, authenticate_client,
    client_redirect_uris, get_client, provider_still_allowed, redirect_uri_registered,
    register_client,
)
from .settings import mcp_enabled
from . import audit
from .models import OAuthAuthCode, OAuthGrant, OAuthRetiredRefresh
from .tokens import (
    AUTH_CODE_TTL, REFRESH_TTL, canonical_resource, code_verifier, issuer,
    mint_access_token, new_secret, pkce_matches, refresh_verifier,
    resource_matches,
)

logger = logging.getLogger(__name__)

well_known_router = APIRouter(tags=["oauth"])
router = APIRouter(prefix="/oauth", tags=["oauth"])
admin_router = APIRouter(prefix="/admin-oauth", tags=["oauth"])
api_router = APIRouter(prefix="/api/oauth", tags=["oauth"])


def _admin(request: Request) -> bool:
    return request.url.path.startswith("/admin-oauth/")

# How long the browser has to sit on the consent screen before the pending
# request goes stale. Long enough to sign in on the way through.
AUTH_REQUEST_TTL = timedelta(minutes=15)

MAX_GRANTS_PER_USER = ROW_QUOTAS["OAuthGrant"]


def _enabled() -> bool:
    """Whether AI connections are on. Admin-controlled, not deployment config."""
    return mcp_enabled()


def _provider_still_allowed(redirect_uri: str) -> bool:
    """Whether the provider this client returns to is still switched on.

    Checked at authorize *and* at refresh, not only at registration. An admin
    who turns ChatGPT off means it, and a client registered while it was on
    would otherwise keep working for as long as its refresh token lasted.
    """
    return provider_still_allowed(redirect_uri)


# ── discovery ───────────────────────────────────────────────────────────────

def _protected_resource_doc(request: Request, *, admin: bool = False) -> dict:
    return {
        "resource": canonical_resource(request, admin=admin),
        "authorization_servers": [issuer(request, admin=admin)],
        "scopes_supported": list(scope_defs.admin_scopes() if admin else scope_defs.SUPPORTED_SCOPES),
        "bearer_methods_supported": ["header"],
        "resource_documentation": f"{issuer(request)}/mcp-setup",
        "resource_policy_uri": f"{issuer(request)}/privacy-policy",
        "resource_tos_uri": f"{issuer(request)}/terms",
    }


def _authorization_server_doc(request: Request, *, admin: bool = False) -> dict:
    base = issuer(request, admin=admin)
    endpoints = base if admin else f"{base}/oauth"
    return {
        "issuer": base,
        "authorization_endpoint": f"{endpoints}/authorize",
        "token_endpoint": f"{endpoints}/token",
        "registration_endpoint": f"{endpoints}/register",
        "revocation_endpoint": f"{endpoints}/revoke",
        "scopes_supported": list(scope_defs.admin_scopes() if admin else scope_defs.SUPPORTED_SCOPES),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": [
            "none", "client_secret_post", "client_secret_basic",
        ],
        "revocation_endpoint_auth_methods_supported": ["none", "client_secret_post"],
        "resource_indicators_supported": True,
        "service_documentation": f"{issuer(request)}/mcp-setup",
    }


@well_known_router.get("/.well-known/oauth-protected-resource")
@well_known_router.get("/.well-known/oauth-protected-resource/mcp")
def protected_resource_metadata(request: Request):
    """RFC 9728. How a client discovers who issues tokens for /mcp."""
    return JSONResponse(_protected_resource_doc(request))


@well_known_router.get("/.well-known/oauth-protected-resource/admin-mcp")
def admin_resource_metadata(request: Request):
    return JSONResponse(_protected_resource_doc(request, admin=True))


@well_known_router.get("/.well-known/oauth-authorization-server")
@well_known_router.get("/.well-known/oauth-authorization-server/mcp")
def authorization_server_metadata(request: Request):
    """RFC 8414. What this authorization server supports."""
    return JSONResponse(_authorization_server_doc(request))


@well_known_router.get("/.well-known/oauth-authorization-server/admin-oauth")
@well_known_router.get("/.well-known/oauth-authorization-server/admin-mcp")
def admin_server_metadata(request: Request):
    return JSONResponse(_authorization_server_doc(request, admin=True))


# ── dynamic client registration ─────────────────────────────────────────────

class RegisterRequest(BaseModel):
    client_name: str | None = Field(None, max_length=MAX_CLIENT_NAME_LEN)
    redirect_uris: list[str] | None = Field(None, max_length=MAX_REDIRECT_URIS)
    grant_types: list[str] | None = Field(None, max_length=10)
    response_types: list[str] | None = Field(None, max_length=10)
    scope: str | None = Field(None, max_length=500)
    token_endpoint_auth_method: str | None = Field(None, max_length=60)


def _registration_error(message: str, code: str = "invalid_client_metadata") -> JSONResponse:
    return JSONResponse({"error": code, "error_description": message}, status_code=400)


@router.post("/register")
@admin_router.post("/register")
def register(body: RegisterRequest, request: Request, db: Session = Depends(get_db)):
    """RFC 7591. Anonymous by design — it is what makes Claude on a phone work."""
    if not _enabled():
        return _registration_error("AI connections are turned off on this server", "access_denied")
    check_rate_ip_shared(client_ip(request), "oauth_register", 60, 3600)

    try:
        uris = body.redirect_uris or []
        if not uris:
            raise RegistrationError("At least one redirect_uri is required")
        requested = scope_defs.parse_scope(body.scope, admin=_admin(request))
        wants_secret = (body.token_endpoint_auth_method or "none") != "none"
        client, raw_secret = register_client(
            db,
            client_name=body.client_name or "AI assistant",
            redirect_uris=uris,
            scope=scope_defs.format_scope(requested),
            wants_secret=wants_secret,
        )
    except RegistrationError as exc:
        return _registration_error(str(exc))
    except scope_defs.ScopeError as exc:
        return _registration_error(str(exc), "invalid_scope")

    payload = {
        "client_id": client.client_id,
        "client_id_issued_at": int(client.created_at.timestamp()),
        "client_name": client.client_name,
        "redirect_uris": client_redirect_uris(client),
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "scope": client.scope,
        "token_endpoint_auth_method": "client_secret_post" if raw_secret else "none",
    }
    if raw_secret:
        # The only time this value exists in a readable form.
        payload["client_secret"] = raw_secret
    return JSONResponse(payload, status_code=201)


# ── authorize ───────────────────────────────────────────────────────────────

def _optional_user(request: Request, db: Session) -> User | None:
    """The signed-in user, or None. The authorize page needs to ask, not demand."""
    try:
        user = get_session_user(request, db)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        return None
    if request.state.session_review_pair:
        return None
    return user


def _is_site_admin(user: User) -> bool:
    # Check the live allowlist, not the flag cached at the last login.
    return not user.is_synthetic and user.email.lower() in get_admin_emails()


def _redirect_error(redirect_uri: str, state: str | None, error: str, description: str):
    params = {"error": error, "error_description": description}
    if state:
        params["state"] = state
    joiner = "&" if urlparse(redirect_uri).query else "?"
    return RedirectResponse(f"{redirect_uri}{joiner}{urlencode(params)}", status_code=302)


def _error_page(title: str, message: str, status_code: int = 400):
    return HTMLResponse(consent_page.render_error(title, message), status_code=status_code)


def _csrf_digest(purpose: str, session_binding: str, request_token: str) -> str:
    return hmac.new(
        JWT_SECRET.encode(),
        f"{purpose}\x00{session_binding}\x00{request_token}".encode(),
        hashlib.sha256,
    ).hexdigest()


def _legacy_consent_csrf(request: Request, request_token: str) -> str:
    return _csrf_digest("oauth-consent", _token_from_request(request) or "", request_token)


def _consent_csrf(request: Request, user: User, request_token: str) -> str:
    lineage = request.state.session_lineage
    if lineage is None:
        return _legacy_consent_csrf(request, request_token)
    # Sliding refresh reissues the cookie but preserves this authenticated
    # sign-in. A new sign-in gives the same account a different lineage.
    binding = f"{user.id}:{user.session_version}:{lineage}"
    return _csrf_digest("oauth-consent-lineage", binding, request_token)


@router.get("/consent.css")
def consent_stylesheet():
    """The consent screen's stylesheet.

    A real file rather than an inline <style> block because the deployment's
    CSP is `style-src 'self'`, which blocks inline styles — the screen rendered
    as unstyled browser defaults on staging until this existed. Public and
    immutable, so it caches hard.
    """
    return Response(
        content=consent_page.STYLESHEET,
        media_type="text/css",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/consent.js")
def consent_script():
    return Response(
        content=consent_page.SCRIPT,
        media_type="application/javascript",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/authorize")
@admin_router.get("/authorize")
def authorize(request: Request, db: Session = Depends(get_db)):
    if not _enabled():
        return _error_page("Not available", "AI connections are turned off on this server.", 404)

    q = request.query_params
    client = get_client(db, q.get("client_id"))
    if client is None:
        return _error_page(
            "Unknown application",
            ("This app is not registered on staging. A production registration or an old saved connection cannot be used here. "
             "Add Epic Stocks Staging Test as a new app using https://staging.epic-stocks.com/mcp and complete OAuth again."
             if issuer(request) == "https://staging.epic-stocks.com" else
             "The application that sent you here is not registered with this server. Recreate this connector so it registers with this server again."),
        )
    if scope_defs.is_admin_scope(client.scope) != _admin(request):
        return _error_page("Wrong connector", "This client belongs to the other MCP server.")

    registered = client_redirect_uris(client)
    redirect_uri = q.get("redirect_uri") or (registered[0] if len(registered) == 1 else None)
    if not redirect_uri or not redirect_uri_registered(client, redirect_uri):
        # Never redirect this one: the request has not established that this is
        # a place we should be sending a browser at all.
        return _error_page(
            "Invalid redirect address",
            "The address this application asked to return you to is not one it registered.",
        )

    if not _provider_still_allowed(redirect_uri):
        return _error_page(
            "Connections from here are turned off",
            "An administrator has disabled AI connections from this provider.",
        )

    state = q.get("state")

    if q.get("response_type") != "code":
        return _redirect_error(redirect_uri, state, "unsupported_response_type",
                               "Only the authorization code flow is supported")

    code_challenge = q.get("code_challenge")
    if not code_challenge:
        return _redirect_error(redirect_uri, state, "invalid_request",
                               "PKCE is required: send code_challenge")
    if q.get("code_challenge_method") != "S256":
        return _redirect_error(redirect_uri, state, "invalid_request",
                               "code_challenge_method must be S256")

    try:
        granted = scope_defs.parse_scope(q.get("scope"), admin=_admin(request))
    except scope_defs.ScopeError as exc:
        return _redirect_error(redirect_uri, state, "invalid_scope", str(exc))

    resource = q.get("resource")
    if not resource_matches(resource, canonical_resource(request, admin=_admin(request))):
        return _redirect_error(redirect_uri, state, "invalid_target",
                               "The resource parameter does not name this server")

    request_token = sign_jwt({
        "typ": "authreq",
        "exp": int((datetime.now(timezone.utc) + AUTH_REQUEST_TTL).timestamp()),
        "cid": client.client_id,
        "ru": redirect_uri,
        "sc": scope_defs.format_scope(granted),
        "cc": code_challenge,
        "st": state or "",
        "res": canonical_resource(request, admin=_admin(request)),
        "ad": _admin(request),
    })

    user = _optional_user(request, db)
    if user is None:
        # Sign in, then come back to exactly this request. The SPA login honours
        # `next` for same-origin paths only.
        nxt = f"/{'admin-oauth' if _admin(request) else 'oauth'}/authorize/resume?request={request_token}"
        response = RedirectResponse(f"/login?next={quote(nxt, safe='')}", status_code=302)
        # A stale browser hint would make Login skip sign-in and resume OAuth
        # without a valid session, for example after a recovery rotates the key.
        if "auth_hint" in request.cookies or "session" in request.cookies:
            clear_session_cookies(response)
        return response

    if scope_defs.is_admin_scope(granted) and not _is_site_admin(user):
        return _redirect_error(redirect_uri, state, "access_denied", "Site admin access required")

    return HTMLResponse(consent_page.render_consent(
        client_name=client.client_name,
        redirect_origin=urlparse(redirect_uri).netloc,
        account_email=user.email,
        requested_scopes=granted,
        admin=_admin(request),
        action=f"/{'admin-oauth' if _admin(request) else 'oauth'}/authorize",
        request_token=request_token,
        csrf=_consent_csrf(request, user, request_token),
    ))


@router.get("/authorize/resume")
@admin_router.get("/authorize/resume")
def authorize_resume(request: Request, db: Session = Depends(get_db)):
    """Where the SPA sends the browser after a sign-in that began at /oauth/authorize.

    The pending request is carried in a signed token rather than a table, so
    there is nothing to expire or clean up, and the parameters cannot be edited
    on the way through the login.
    """
    if not _enabled():
        return _error_page("Not available", "AI connections are turned off on this server.", 404)

    try:
        pending = decode_jwt(request.query_params.get("request") or "")
        if pending.get("typ") != "authreq":
            raise ValueError("wrong token type")
        if bool(pending.get("ad")) != _admin(request):
            raise ValueError("wrong authorization server")
    except ValueError:
        return _error_page(
            "That took too long",
            "This connection request has expired. Start again from the application.",
        )

    user = _optional_user(request, db)
    if user is None:
        return _error_page("Not signed in", "Sign in and try connecting again.", 401)

    if scope_defs.is_admin_scope(pending["sc"]) and not _is_site_admin(user):
        return _redirect_error(pending["ru"], pending.get("st") or None,
                               "access_denied", "Site admin access required")

    client = get_client(db, pending.get("cid"))
    if client is None or not redirect_uri_registered(client, pending.get("ru", "")):
        return _error_page("Unknown application", "This application is no longer registered.")

    request_token = request.query_params.get("request") or ""
    return HTMLResponse(consent_page.render_consent(
        client_name=client.client_name,
        redirect_origin=urlparse(pending["ru"]).netloc,
        account_email=user.email,
        requested_scopes=pending["sc"].split(),
        admin=_admin(request),
        action=f"/{'admin-oauth' if _admin(request) else 'oauth'}/authorize",
        request_token=request_token,
        csrf=_consent_csrf(request, user, request_token),
    ))


@router.post("/authorize")
@admin_router.post("/authorize")
def authorize_decide(request: Request, decision: str = Form(...),
                     request_token: str = Form(..., alias="request"),
                     csrf: str = Form(...), read_only: str | None = Form(default=None),
                     permission_selection: str | None = Form(default=None),
                     selected_scope: list[str] | None = Form(default=None),
                     db: Session = Depends(get_db)):
    if not _enabled():
        return _error_page("Not available", "AI connections are turned off on this server.", 404)

    try:
        pending = decode_jwt(request_token)
        if pending.get("typ") != "authreq":
            raise ValueError("wrong token type")
        if bool(pending.get("ad")) != _admin(request):
            raise ValueError("wrong authorization server")
    except ValueError:
        return _error_page(
            "That took too long",
            "This connection request has expired. Start again from the application.",
        )

    user = _optional_user(request, db)
    if user is None:
        return _error_page("Not signed in", "Sign in and try connecting again.", 401)

    submitted_csrf = csrf.encode()
    valid_csrf = hmac.compare_digest(submitted_csrf, _consent_csrf(request, user, request_token).encode())
    # Accept forms already rendered before the deployment if their original
    # cookie is still present. Refreshed cookies use the lineage binding.
    if not valid_csrf and not hmac.compare_digest(
        submitted_csrf, _legacy_consent_csrf(request, request_token).encode(),
    ):
        # The session cookie is SameSite=Lax, so a cross-site POST does not
        # carry it at all. This is the second lock on the same door: without it,
        # anyone who can register a client could try to have a signed-in user
        # approve it without meaning to.
        return _error_page("Could not verify that request", "Please start again.", 400)

    redirect_uri = pending["ru"]
    state = pending.get("st") or None

    client = get_client(db, pending.get("cid"))
    if client is None or not redirect_uri_registered(client, redirect_uri):
        return _error_page("Unknown application", "This application is no longer registered.")

    if decision != "allow":
        return _redirect_error(redirect_uri, state, "access_denied",
                               "The user declined the connection")

    scope = scope_defs.format_scope(
        [s for s in pending["sc"].split() if s != scope_defs.IMPORT_PROPOSE])
    if _admin(request):
        if not _is_site_admin(user):
            return _redirect_error(redirect_uri, state, "access_denied", "Site admin access required")
    if permission_selection is not None or selected_scope is not None:
        # The signed request fixes the client, resource and initial selection.
        # Only this session-authenticated, CSRF-checked consent may change it.
        allowed = scope_defs.admin_scopes() if _admin(request) else scope_defs.SUPPORTED_SCOPES
        if permission_selection != "1" or not selected_scope:
            return _error_page("Choose permissions", "Select at least one permission, or cancel.", 400)
        if len(selected_scope) > len(allowed) or any(s not in allowed for s in selected_scope):
            return _error_page("Invalid permissions", "Choose only the permissions offered on this screen.", 400)
        try:
            scope = scope_defs.format_scope(scope_defs.parse_scope(
                " ".join(s for s in allowed if s in selected_scope), admin=_admin(request),
            ))
        except scope_defs.ScopeError as exc:
            return _error_page("Invalid permissions", str(exc), 400)
    elif _admin(request):
        # Without an explicit selection (a consent form from before the
        # checkboxes), privileged permissions are never granted just because they were requested.
        scope = scope_defs.format_scope([s for s in scope.split() if s in scope_defs.ADMIN_DEFAULT_SCOPES])
    elif read_only:
        # Compatibility for a consent page opened before deployment.
        # Keep the reads, drop every write.
        scope = scope_defs.format_scope(
            [s for s in scope.split() if s not in scope_defs.WRITING_SCOPES])
        if not scope:
            return _redirect_error(redirect_uri, state, "access_denied",
                                   "Nothing left to grant once writes were declined")

    live = db.query(OAuthGrant).filter(OAuthGrant.user_id == user.id).count()
    if live >= MAX_GRANTS_PER_USER:
        return _redirect_error(
            redirect_uri, state, "access_denied",
            f"This account already has the maximum of {MAX_GRANTS_PER_USER} connections. "
            "Disconnect one in Settings and try again.",
        )

    raw_code = new_secret()
    db.add(OAuthAuthCode(
        code=code_verifier(raw_code),
        user_id=user.id,
        client_id=client.client_id,
        redirect_uri=redirect_uri,
        scope=scope,
        code_challenge=pending["cc"],
        resource=pending.get("res") or None,
        expires_at=datetime.now(timezone.utc) + AUTH_CODE_TTL,
    ))
    db.commit()

    params = {"code": raw_code}
    if state:
        params["state"] = state
    joiner = "&" if urlparse(redirect_uri).query else "?"
    return RedirectResponse(f"{redirect_uri}{joiner}{urlencode(params)}", status_code=302)


# ── token ───────────────────────────────────────────────────────────────────

def _token_error(error: str, description: str, status_code: int = 400) -> JSONResponse:
    return JSONResponse(
        {"error": error, "error_description": description},
        status_code=status_code,
        headers={"Cache-Control": "no-store"},
    )


def _client_secret_from(request: Request, form_secret: str | None) -> str | None:
    """client_secret_post, or the Basic header form of client_secret_basic."""
    if form_secret:
        return form_secret
    header = request.headers.get("Authorization", "")
    scheme, _, credential = header.partition(" ")
    if scheme.lower() != "basic" or not credential.strip():
        return None
    import base64
    try:
        decoded = base64.b64decode(credential.strip()).decode()
    except Exception:
        return None
    _, _, secret = decoded.partition(":")
    return secret or None


def _issue(db: Session, request: Request, grant: OAuthGrant, user: User, *,
           expected_refresh: str | None = None, reviewer_locked=False) -> JSONResponse:
    """Mint a fresh pair and rotate the refresh token."""
    raw_refresh = new_secret()
    now = datetime.now(timezone.utc)
    rotation = update(OAuthGrant).where(OAuthGrant.id == grant.id)
    if expected_refresh is None:
        # Re-authorization also replaces a token in the existing grant family.
        # Lock the row so we retire the verifier actually being replaced.
        current = db.query(OAuthGrant).filter_by(id=grant.id).with_for_update().populate_existing().first()
        if current is None:
            db.rollback()
            return _token_error("invalid_grant", "That connection is no longer current")
        previous = current.refresh_token
    else:
        # A refresh can replace only the verifier it already checked.
        previous = expected_refresh
        rotation = rotation.where(OAuthGrant.refresh_token == expected_refresh)
    result = db.execute(rotation.values(
        refresh_token=refresh_verifier(raw_refresh),
        refresh_expires_at=now + REFRESH_TTL,
        last_used_at=now,
    ))
    if result.rowcount != 1:
        db.rollback()
        return _token_error("invalid_grant", "That connection is no longer current")
    if previous is not None:
        # The successful UPDATE holds the family row lock, so simultaneous
        # rotations cannot race this bound. Dropping history would reopen the
        # replay gap; disconnect the family and require fresh consent instead.
        if db.query(OAuthRetiredRefresh).filter_by(grant_id=grant.id).count() >= quota.MAX_RETIRED_REFRESHES_PER_GRANT:
            from .connections import revoke_grant
            revoke_grant(db, grant, lock_held=reviewer_locked)
            return _token_error("invalid_grant", "This connection must be authorized again")
        # Publish the successor and the predecessor's verifier atomically.
        # Never store the raw token, and never insert a verifier on a lost CAS.
        db.add(OAuthRetiredRefresh(verifier=previous, grant_id=grant.id))
    # Snapshot before commit: a racing replay can revoke the grant as soon
    # as this transaction publishes the retired verifier. Do not ORM-refresh
    # a deleted grant while constructing the successful rotation response.
    grant_id, scope, client_id = grant.id, grant.scope, grant.client_id
    user_id, session_version = user.id, int(user.session_version)
    db.commit()

    access, expires_in = mint_access_token(
        grant_id=grant_id,
        user_id=user_id,
        session_version=session_version,
        scope=scope,
        audience=canonical_resource(request, admin=_admin(request)),
        client_id=client_id,
    )
    return JSONResponse(
        {
            "access_token": access,
            "token_type": "Bearer",
            "expires_in": expires_in,
            "refresh_token": raw_refresh,
            "scope": scope,
        },
        headers={"Cache-Control": "no-store"},
    )


def _refresh_grant(db: Session, verifier: str) -> tuple[OAuthGrant | None, bool]:
    """Locate a live family by its current or previously rotated verifier."""
    grant = db.query(OAuthGrant).filter_by(refresh_token=verifier).populate_existing().first()
    if grant is not None:
        return grant, False
    grant = db.query(OAuthGrant).join(
        OAuthRetiredRefresh, OAuthRetiredRefresh.grant_id == OAuthGrant.id
    ).filter(OAuthRetiredRefresh.verifier == verifier).populate_existing().first()
    return grant, grant is not None


@router.post("/token")
@admin_router.post("/token")
def token(request: Request, grant_type: str = Form(...),
          code: str | None = Form(None), redirect_uri: str | None = Form(None),
          client_id: str | None = Form(None), code_verifier: str | None = Form(None),
          client_secret: str | None = Form(None), refresh_token: str | None = Form(None),
          resource: str | None = Form(None), db: Session = Depends(get_db)):
    enabled = _enabled()
    if not enabled and (not _admin(request) or grant_type != "refresh_token"):
        return _token_error("invalid_request", "AI connections are turned off", 404)

    check_rate_ip_shared(client_ip(request), "oauth_token", 600, 900)
    if resource and not resource_matches(resource, canonical_resource(request, admin=_admin(request))):
        return _token_error("invalid_target", "The resource parameter does not name this MCP server")
    presented_secret = _client_secret_from(request, client_secret)

    from contextlib import nullcontext
    from scaffold.reviewers import identity
    from scaffold.synthetic_accounts import account_lock
    row = None
    if grant_type == 'authorization_code' and code:
        row = db.query(OAuthAuthCode).filter_by(code=code_verifier_of(code)).first()
    elif grant_type == 'refresh_token' and refresh_token:
        row, _ = _refresh_grant(db, refresh_verifier(refresh_token))
    user = db.get(User, row.user_id) if row else None
    if not enabled and (row is None or not scope_defs.has_scope(row.scope, scope_defs.ADMIN_OPERATE)
                        or user is None or not _is_site_admin(user)):
        return _token_error("invalid_request", "AI connections are turned off", 404)
    guard = account_lock(db, user.id) if identity(user) else nullcontext()
    with guard:
        return _token_grant(db, request, grant_type, code, redirect_uri, client_id, code_verifier, presented_secret, refresh_token, reviewer_locked=identity(user))


def _token_grant(db, request, grant_type, code, redirect_uri, client_id, code_verifier, presented_secret, refresh_token, *, reviewer_locked=False):
    if grant_type == "authorization_code":
        return _exchange_code(db, request, code, redirect_uri, client_id,
                              code_verifier, presented_secret, reviewer_locked=reviewer_locked)
    if grant_type == "refresh_token":
        return _refresh(db, request, refresh_token, client_id, presented_secret, reviewer_locked=reviewer_locked)
    return _token_error("unsupported_grant_type", f"Unsupported grant_type '{grant_type}'")


def _exchange_code(db: Session, request: Request, raw_code: str | None,
                   redirect_uri: str | None, client_id: str | None,
                   verifier: str | None, presented_secret: str | None, *, reviewer_locked=False) -> JSONResponse:
    if not raw_code or not verifier:
        return _token_error("invalid_request", "code and code_verifier are required")

    row = db.query(OAuthAuthCode).filter(
        OAuthAuthCode.code == code_verifier_of(raw_code)
    ).first()
    if row is None:
        return _token_error("invalid_grant", "That code is not valid")

    # Single use, whatever happens next: a code that has been presented once is
    # spent, including when the rest of this request turns out to be wrong.
    expires_at = row.expires_at
    stored = {
        "user_id": row.user_id, "client_id": row.client_id,
        "redirect_uri": row.redirect_uri, "scope": row.scope,
        "code_challenge": row.code_challenge, "resource": row.resource,
    }
    db.delete(row)
    db.commit()

    if _aware(expires_at) < datetime.now(timezone.utc):
        return _token_error("invalid_grant", "That code has expired")
    if client_id and client_id != stored["client_id"]:
        return _token_error("invalid_grant", "That code was issued to another client")
    if redirect_uri and redirect_uri != stored["redirect_uri"]:
        return _token_error("invalid_grant", "redirect_uri does not match the authorization")
    if not pkce_matches(stored["code_challenge"], verifier):
        return _token_error("invalid_grant", "PKCE verification failed")
    if stored["resource"] != canonical_resource(request, admin=_admin(request)):
        return _token_error("invalid_grant", "That code belongs to another MCP server")
    if scope_defs.is_admin_scope(stored["scope"]) != _admin(request):
        return _token_error("invalid_grant", "That code belongs to another MCP server")

    client = get_client(db, stored["client_id"])
    if client is None:
        return _token_error("invalid_client", "Unknown client", 401)
    if scope_defs.is_admin_scope(client.scope) != _admin(request):
        return _token_error("invalid_client", "Client belongs to another MCP server", 401)
    if not authenticate_client(client, presented_secret):
        return _token_error("invalid_client", "Client authentication failed", 401)

    user = db.get(User, stored["user_id"])
    from scaffold.reviewers import allowed_identity
    if not allowed_identity(db, user):
        return _token_error("invalid_grant", "The account is unavailable")

    grant = db.query(OAuthGrant).filter(
        OAuthGrant.user_id == user.id,
        OAuthGrant.client_id == client.client_id,
    ).first()
    if grant is None:
        grant = OAuthGrant(
            user_id=user.id,
            client_id=client.client_id,
            client_name=client.client_name,
            scope=stored["scope"],
            session_version=int(user.session_version),
        )
        db.add(grant)
    else:
        # Re-authorizing replaces the scope with what was just consented to.
        grant.scope = stored["scope"]
        grant.client_name = client.client_name
        grant.session_version = int(user.session_version)
    client.last_used_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(grant)
    audit.record(db, user_id=user.id, grant_id=grant.id,
                 client_name=grant.client_name, event=audit.CONNECTED)
    return _issue(db, request, grant, user, reviewer_locked=reviewer_locked)


def _refresh(db: Session, request: Request, raw_refresh: str | None,
             client_id: str | None, presented_secret: str | None, *, reviewer_locked=False,
             replay_only=False) -> JSONResponse:
    if not raw_refresh:
        return _token_error("invalid_request", "refresh_token is required")

    expected_refresh = refresh_verifier(raw_refresh)
    grant, replayed = _refresh_grant(db, expected_refresh)
    if grant is None or (replay_only and not replayed):
        return _token_error("invalid_grant", "That refresh token is not valid")
    if scope_defs.is_admin_scope(grant.scope) != _admin(request):
        return _token_error("invalid_grant", "That connection belongs to another MCP server")
    if not replayed and grant.refresh_expires_at and _aware(grant.refresh_expires_at) < datetime.now(timezone.utc):
        return _token_error("invalid_grant", "That refresh token has expired")
    if client_id and client_id != grant.client_id:
        return _token_error("invalid_grant", "That token was issued to another client")

    client = get_client(db, grant.client_id)
    if client is None:
        return _token_error("invalid_client", "Unknown client", 401)
    if scope_defs.is_admin_scope(client.scope) != _admin(request):
        return _token_error("invalid_client", "Client belongs to another MCP server", 401)
    if not authenticate_client(client, presented_secret):
        return _token_error("invalid_client", "Client authentication failed", 401)
    if not any(_provider_still_allowed(uri) for uri in client_redirect_uris(client)):
        # Switched off since this connection was made. Drop it rather than
        # letting it live out its refresh window.
        from .connections import revoke_grant
        revoke_grant(db, grant, lock_held=reviewer_locked)
        return _token_error("invalid_grant", "AI connections from this provider are turned off")

    user = db.get(User, grant.user_id)
    from scaffold.reviewers import allowed_identity
    if not allowed_identity(db, user):
        return _token_error("invalid_grant", "The account is unavailable")
    if int(grant.session_version) != int(user.session_version):
        # Signed out everywhere since this was authorized.
        from .connections import revoke_grant
        revoke_grant(db, grant, lock_held=reviewer_locked)
        return _token_error("invalid_grant", "This connection was signed out. Connect again.")

    if replayed:
        # Only a known predecessor, presented to the correct issuer by its
        # authenticated client, is evidence of reuse. Revoke the entire live
        # family (including outstanding access tokens and staging fixtures).
        from .connections import revoke_grant
        revoke_grant(db, grant, lock_held=reviewer_locked)
        return _token_error("invalid_grant", "That connection is no longer current")

    response = _issue(db, request, grant, user, expected_refresh=expected_refresh,
                      reviewer_locked=reviewer_locked)
    if response.status_code != 200:
        # The compare-and-swap can lose to a simultaneous successful refresh.
        # Its transaction has rolled back. Re-read history and handle a proven
        # replay, but never retry minting for the losing request.
        return _refresh(db, request, raw_refresh, client_id, presented_secret,
                        reviewer_locked=reviewer_locked, replay_only=True)
    return response


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def code_verifier_of(raw: str) -> str:
    """Named apart from the `code_verifier` form field, which means something else."""
    return code_verifier(raw)


@router.post("/revoke")
@admin_router.post("/revoke")
def revoke(request: Request, token: str = Form(...),
           token_type_hint: str | None = Form(None), db: Session = Depends(get_db)):
    """RFC 7009. Always 200, so a caller cannot probe which tokens exist."""
    grant = db.query(OAuthGrant).filter(
        OAuthGrant.refresh_token == refresh_verifier(token)
    ).first()
    if grant is None:
        try:
            payload = decode_jwt(token)
            if token_type(payload) == "mcp" and payload.get("gid"):
                grant = db.get(OAuthGrant, int(payload["gid"]))
        except (ValueError, KeyError, TypeError):
            grant = None
    if grant is not None and scope_defs.is_admin_scope(grant.scope) != _admin(request):
        grant = None
    if grant is not None:
        from .connections import revoke_grant
        revoke_grant(db, grant)
    return JSONResponse({}, status_code=200)


# ── the connections list, for Settings ──────────────────────────────────────

@api_router.get("/connections")
def list_connections(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(OAuthGrant).filter(
        OAuthGrant.user_id == user.id
    ).order_by(OAuthGrant.created_at.desc()).all()
    return [
        {
            "id": g.id,
            "client_name": g.client_name or "AI assistant",
            "scopes": g.scope.split(),
            "created_at": g.created_at.isoformat() if g.created_at else None,
            "last_used_at": g.last_used_at.isoformat() if g.last_used_at else None,
        }
        for g in rows
    ]


MAX_ACTIVITY_ROWS = 50


@api_router.get("/activity")
def my_activity(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """What this account's assistants have done lately.

    Tool names and times, never figures — the audit table holds no financial
    data, so there is none to show. Enough to answer "did it read my salary?".
    """
    from .models import McpAudit

    rows = db.query(McpAudit).filter(
        McpAudit.user_id == user.id
    ).order_by(McpAudit.created_at.desc(), McpAudit.id.desc()).limit(MAX_ACTIVITY_ROWS).all()
    return [
        {
            "id": r.id,
            "client_name": r.client_name or "AI assistant",
            "event": r.event,
            "tool": r.tool,
            "outcome": r.outcome,
            "at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in rows
    ]


@api_router.delete("/connections/{grant_id}", status_code=204)
def disconnect(grant_id: int, user: User = Depends(get_current_user),
               db: Session = Depends(get_db)):
    """Deleting the row is the revocation — every /mcp call loads it."""
    grant = db.query(OAuthGrant).filter(
        OAuthGrant.id == grant_id, OAuthGrant.user_id == user.id
    ).first()
    if grant is None:
        raise HTTPException(404, "Connection not found")
    from .connections import revoke_grant
    revoke_grant(db, grant)
