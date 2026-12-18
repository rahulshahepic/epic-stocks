"""A stub OIDC provider for tests: a controlled identity provider the
real sign-in flow can run against, with no external service involved.

Mounted only when E2E_TEST=1 (the same gate as /api/auth/test-login),
and every route refuses outright when the process looks like
production (DOMAIN set or APP_ENV=production), so the stub can never
serve a real deployment. It implements just enough of the protocol
for the app's generic OIDC provider to complete a genuine flow:

  GET  /.well-known/openid-configuration   discovery, derived per request
  GET  /authorize                          account form (allow / deny)
  POST /authorize/decide                   issues a code, or an error
  POST /token                              PKCE S256 verified exchange
  GET  /jwks                               the signing key's public half

Codes are single-use, expire after five minutes, and are bound to the
PKCE challenge and redirect URI they were issued for. The signing key
is generated per process; identities are whatever the authorize form
is submitted with, so a test chooses who it signs in as.
"""

import base64
import hashlib
import html
import os
import secrets
import time

from fastapi import APIRouter, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from joserfc import jwt
from joserfc.jwk import RSAKey

router = APIRouter(prefix="/test-idp", tags=["test-idp"])

_KEY = RSAKey.generate_key(2048, parameters={"kid": "stub-idp-1"})
# A second key that is never published in the JWKS: tokens signed with
# it must fail verification at the app, like a misconfigured real IdP.
_WRONG_KEY = RSAKey.generate_key(2048, parameters={"kid": "stub-idp-wrong"})
_CODES: dict[str, dict] = {}
_CODE_TTL_SECS = 300
# Faults a test can ask the authorize form for. Each is stored with the
# authorization code and applied when the token is issued, so the app
# sees exactly the broken provider behavior the fault names.
FAULTS = ("expired", "wrong-key", "no-email")


def _refuse_in_production() -> None:
    if os.getenv("DOMAIN") or os.getenv("APP_ENV") == "production":
        raise HTTPException(status_code=404, detail="Not found")


def _base(request: Request) -> str:
    return str(request.base_url).rstrip("/") + "/test-idp"


@router.get("/.well-known/openid-configuration")
def discovery(request: Request):
    _refuse_in_production()
    base = _base(request)
    return {
        "issuer": base,
        "authorization_endpoint": base + "/authorize",
        "token_endpoint": base + "/token",
        "jwks_uri": base + "/jwks",
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"],
        "code_challenge_methods_supported": ["S256"],
    }


@router.get("/jwks")
def jwks():
    _refuse_in_production()
    return {"keys": [_KEY.as_dict(private=False)]}


@router.get("/authorize", response_class=HTMLResponse)
def authorize(request: Request, client_id: str = "", redirect_uri: str = "",
              state: str = "", code_challenge: str = "",
              code_challenge_method: str = "", response_type: str = ""):
    _refuse_in_production()
    if response_type != "code" or not code_challenge or code_challenge_method != "S256":
        raise HTTPException(status_code=400,
                            detail="Stub IdP requires response_type=code with a S256 challenge")
    if not client_id or not redirect_uri or not state:
        raise HTTPException(status_code=400,
                            detail="Stub IdP requires client_id, redirect_uri and state")
    hidden = "".join(
        f'<input type="hidden" name="{html.escape(k, quote=True)}" value="{html.escape(v, quote=True)}">'
        for k, v in {
            "client_id": client_id, "redirect_uri": redirect_uri, "state": state,
            "code_challenge": code_challenge,
        }.items())
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Stub identity provider</title></head>
<body>
  <h1>Stub identity provider</h1>
  <p>Test-only sign-in page. Choose the identity to sign in with.</p>
  <form method="post" action="/test-idp/authorize/decide">
    {hidden}
    <label>Email <input name="email" type="email" value="stub-user@example.test" required></label>
    <label>Name <input name="name" type="text" value="Stub User"></label>
    <label>Fault
      <select name="fault">
        <option value="">None</option>
        <option value="expired">Expired token</option>
        <option value="wrong-key">Wrong signing key</option>
        <option value="no-email">No email claim</option>
      </select>
    </label>
    <button type="submit" name="decision" value="allow">Sign in</button>
    <button type="submit" name="decision" value="deny">Cancel</button>
  </form>
</body></html>"""


@router.post("/authorize/decide")
def authorize_decide(client_id: str = Form(...), redirect_uri: str = Form(...),
                     state: str = Form(...), code_challenge: str = Form(...),
                     email: str = Form(""), name: str = Form(""),
                     fault: str = Form(""), decision: str = Form(...)):
    _refuse_in_production()
    if fault and fault not in FAULTS:
        raise HTTPException(status_code=400, detail="Unknown stub IdP fault")
    sep = "&" if "?" in redirect_uri else "?"
    if decision != "allow":
        return RedirectResponse(
            f"{redirect_uri}{sep}error=access_denied"
            f"&error_description=Sign-in%20was%20cancelled%20at%20the%20provider"
            f"&state={state}", status_code=302)
    code = secrets.token_urlsafe(24)
    _CODES[code] = {
        "challenge": code_challenge, "redirect_uri": redirect_uri,
        "client_id": client_id, "email": email.strip(), "name": name.strip(),
        "fault": fault, "expires": time.time() + _CODE_TTL_SECS,
    }
    return RedirectResponse(f"{redirect_uri}{sep}code={code}&state={state}", status_code=302)


@router.post("/token")
def token(request: Request, grant_type: str = Form(...), code: str = Form(...),
          redirect_uri: str = Form(...), code_verifier: str = Form(...),
          client_id: str = Form(...)):
    _refuse_in_production()
    grant = _CODES.pop(code, None)

    def invalid(reason: str):
        return JSONResponse(status_code=400,
                            content={"error": "invalid_grant", "error_description": reason})

    if grant is None:
        return invalid("unknown or already-used code")
    if grant["expires"] < time.time():
        return invalid("code expired")
    if grant_type != "authorization_code":
        return invalid("grant_type must be authorization_code")
    if redirect_uri != grant["redirect_uri"]:
        return invalid("redirect_uri does not match the authorization request")
    if client_id != grant["client_id"]:
        return invalid("client_id does not match the authorization request")
    digest = hashlib.sha256(code_verifier.encode()).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    if not secrets.compare_digest(challenge, grant["challenge"]):
        return invalid("PKCE verification failed")

    now = int(time.time())
    fault = grant.get("fault", "")
    sub = "stub-" + hashlib.sha256(grant["email"].encode()).hexdigest()[:24]
    claims = {
        "iss": _base(request), "aud": client_id, "sub": sub,
        "iat": now - 600 if fault == "expired" else now,
        "exp": now - 300 if fault == "expired" else now + 300,
        "name": grant["name"] or None,
    }
    if fault != "no-email":
        claims.update({"email": grant["email"], "email_verified": True})
    signing_key = _WRONG_KEY if fault == "wrong-key" else _KEY
    kid = "stub-idp-wrong" if fault == "wrong-key" else "stub-idp-1"
    id_token = jwt.encode({"alg": "RS256", "kid": kid}, claims, signing_key)
    return {"access_token": "stub-access-token", "token_type": "Bearer",
            "expires_in": 300, "id_token": id_token}
