"""HTTP policy for the enrolled Railway web services, without a proxy container.

Only the provider health check bypasses the origin proof, on its dedicated
host and exact readiness route. Public edge rules must block *all* non-matching
requests; this guard is independent of the edge configuration.
"""
import hashlib
import hmac
import ipaddress
import os
import re

from starlette.responses import JSONResponse, HTMLResponse

ORIGIN_HEADER = b"x-epic-origin-verify"
CANONICAL_HOST = b"staging.epic-stocks.com"
HEALTHCHECK_HOST = b"healthcheck.railway.app"
READINESS_PATH = "/api/health"
ORIGIN_DIGEST = "RAILWAY_STAGING_ORIGIN_SHA256"
PREVIOUS_DIGEST = "RAILWAY_STAGING_ORIGIN_PREVIOUS_SHA256"
TRUSTED_IP = "railway_verified_client_ip"
TOKEN = re.compile(rb"[A-Za-z0-9_-]{43}")
DIGEST = re.compile(r"[a-f0-9]{64}")

SECURITY_HEADERS = {
    b"strict-transport-security": b"max-age=63072000; includeSubDomains; preload",
    b"x-content-type-options": b"nosniff",
    b"x-frame-options": b"DENY",
    b"referrer-policy": b"strict-origin-when-cross-origin",
    b"permissions-policy": b"geolocation=(), camera=(), microphone=()",
}
NORMAL_CSP = b"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
OAUTH_CSP = b"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
ASSET = re.compile(r"/assets/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+")
REVALIDATE = frozenset({
    "/", "/index.html", "/sw.js", "/manifest.json", "/favicon.svg", "/favicon.ico",
    "/favicon-16x16.png", "/favicon-32x32.png", "/apple-touch-icon.png",
    "/favicon-staging.svg", "/apple-touch-icon-staging.png",
    "/icon-192.png", "/icon-512.png", "/icon-staging-192.png", "/icon-staging-512.png",
})
NO_STORE = {
    b"cache-control": b"no-store", b"cdn-cache-control": b"no-store",
    b"surrogate-control": b"no-store",
}


def _one(headers, name):
    values = [value for key, value in headers if key.lower() == name]
    return values[0] if len(values) == 1 else None


def _client_ip(headers):
    value = _one(headers, b"cf-connecting-ip")
    try:
        # Cloudflare supplies one address, never a list, port or interface ID.
        if value is None or b"%" in value:
            return None
        return str(ipaddress.ip_address(value.decode("ascii")))
    except (ValueError, UnicodeError):
        return None


def provider_probe(scope):
    return (
        scope.get("method") == "GET"
        and scope.get("path") == READINESS_PATH
        and scope.get("raw_path", READINESS_PATH.encode()) == READINESS_PATH.encode()
        and not scope.get("query_string")
        and _one(scope.get("headers", ()), b"host") == HEALTHCHECK_HOST
    )


class RailwayOriginMiddleware:
    """Authenticate each enrolled Railway request before CORS, parsing or auth."""

    def __init__(self, app, enabled, *, canonical_host=CANONICAL_HOST,
                 origin_digest=ORIGIN_DIGEST, previous_digest=PREVIOUS_DIGEST):
        self.app = app
        self.enabled = enabled
        self.canonical_host = canonical_host
        self.origin_digest = origin_digest
        self.previous_digest = previous_digest

    async def __call__(self, scope, receive, send):
        if not self.enabled() or scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            # No websocket endpoints are exposed by this service.
            await send({"type": "websocket.close", "code": 1008})
            return
        headers = scope.get("headers", ())
        digest = os.getenv(self.origin_digest, "")
        previous = os.getenv(self.previous_digest, "")
        token = _one(headers, ORIGIN_HEADER)
        ip = _client_ip(headers)
        authenticated = (
            _one(headers, b"host") == self.canonical_host
            and DIGEST.fullmatch(digest) is not None
            and token is not None
            and TOKEN.fullmatch(token) is not None
            and (hmac.compare_digest(hashlib.sha256(token).hexdigest(), digest)
                 or (DIGEST.fullmatch(previous) is not None
                     and hmac.compare_digest(hashlib.sha256(token).hexdigest(), previous)))
            and ip is not None
        )
        if not provider_probe(scope) and not authenticated:
            await JSONResponse({"detail": "Forbidden"}, status_code=403)(scope, receive, send)
            return
        # Do not leave the credential available to routers, diagnostics or logs.
        scope = dict(scope)
        scope["headers"] = [(key, value) for key, value in headers if key.lower() != ORIGIN_HEADER]
        scope["state"] = {**scope.get("state", {}), TRUSTED_IP: ip if authenticated else None}
        await self.app(scope, receive, send)


def _private_path(path):
    return path in {"/api", "/oauth", "/admin-oauth", "/mcp", "/admin-mcp", "/auth"} or path.startswith(
        ("/api/", "/oauth/", "/admin-oauth/", "/mcp/", "/admin-mcp/", "/auth/", "/.well-known/")
    )


def maintenance_response(scope, detail="Staging database move in progress"):
    """The same maintenance page as Caddy, with an explicit one-policy CSP."""
    if _private_path(scope.get("path", "")):
        return JSONResponse({"detail": detail}, status_code=503,
                            headers={"Cache-Control": "no-store, no-cache", "CDN-Cache-Control": "no-store",
                                     "Surrogate-Control": "no-store"})
    return HTMLResponse(MAINTENANCE_HTML, status_code=503,
                        headers={"Cache-Control": "no-store, no-cache", "CDN-Cache-Control": "no-store",
                                 "Surrogate-Control": "no-store"})


class RailwayHTTPPolicyMiddleware:
    """Set exactly one security/cache policy, including error and stream starts."""

    def __init__(self, app, enabled):
        self.app = app
        self.enabled = enabled

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not self.enabled():
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        method = scope.get("method")

        started = False

        async def secured(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                headers = message.get("headers", [])
                existing = {key.lower(): value for key, value in headers}
                status = message["status"]
                csp = OAUTH_CSP if path.startswith(("/oauth/", "/admin-oauth/")) else NORMAL_CSP
                # The pause middleware uses the dedicated maintenance HTML.
                if status == 503 and existing.get(b"content-type", b"").startswith(b"text/html"):
                    csp = MAINTENANCE_CSP
                policy = {**SECURITY_HEADERS, b"content-security-policy": csp, **NO_STORE}
                if status == 503:
                    policy[b"cache-control"] = b"no-store, no-cache"
                if (method in ("GET", "HEAD") and status in (200, 206, 304)
                        and b"set-cookie" not in existing and not _private_path(path)):
                    if ASSET.fullmatch(path) and not existing.get(b"content-type", b"").startswith(b"text/html"):
                        policy[b"cache-control"] = b"public, max-age=31536000, immutable"
                        policy[b"cdn-cache-control"] = b"public, max-age=31536000, immutable"
                        policy[b"surrogate-control"] = b"max-age=31536000"
                    elif path in REVALIDATE or existing.get(b"content-type", b"").startswith(b"text/html"):
                        policy[b"cache-control"] = b"private, no-cache"
                message = {**message, "headers": [(key, value) for key, value in headers if key.lower() not in policy]
                           + list(policy.items())}
            await send(message)

        try:
            await self.app(scope, receive, secured)
        except Exception:
            # Errors in wrappers outside Starlette must also carry the policy.
            if not started:
                await JSONResponse({"detail": "Internal server error"}, status_code=500)(scope, receive, secured)
            raise


MAINTENANCE_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="20">
  <title>Down for Maintenance</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
         display:flex;align-items:center;justify-content:center;
         min-height:100vh;background:#f9fafb;color:#111827}
    .card{max-width:420px;padding:2rem;text-align:center}
    h1{font-size:1.5rem;font-weight:600;margin-bottom:.75rem}
    p{color:#6b7280;font-size:.875rem;line-height:1.5}
    .dot{display:inline-block;width:10px;height:10px;border-radius:50%;
         background:#f59e0b;margin-bottom:1.25rem;
         animation:pulse 2s ease-in-out infinite}
    @keyframes pulse{0%,100%{opacity:1;transform:scale(1)}
                     50%{opacity:.4;transform:scale(.85)}}
  </style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>Down for Maintenance</h1>
    <p>We&#39;ll be back shortly.<br>This page will refresh automatically.</p>
  </div>
</body>
</html>"""
MAINTENANCE_CSP = b"default-src 'none'; style-src 'sha256-xMh+Nqpx9KJvmI29lubtlkoQN9gMnoH6cBHwytJ9i2I='"
