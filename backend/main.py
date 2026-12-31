import anyio
import asyncio
import logging
import sys
import os
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session
from sqlalchemy.orm.exc import StaleDataError
from starlette.middleware.cors import CORSMiddleware
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse
import database

from scaffold.routers import auth_router, admin, backups, notifications, push, unsubscribe, reports, plugin_downloads, mcp_setup, onboarding, reviewers, test_users, public_privacy, staging_review
from app.routers import demo, interest_checkpoints, changes, grants, loans, prices, events, flows, import_export, epic_import, sales, cache as cache_router, tips, content, sharing, trial, product_usage
from app.routers.retirement import retirement_router, dashboard_prefs_router
from scaffold.oauth import router as oauth_router
from scaffold.oauth.router import well_known_router as oauth_well_known_router
from app.mcp import transport as mcp_transport
from scaffold.auth import SessionRejected, clear_session_cookies, get_current_user
from scaffold.body_limit import BodyLimitMiddleware
from scaffold.railway_http import RailwayOriginMiddleware, RailwayHTTPPolicyMiddleware, provider_probe, READINESS_PATH
from scaffold.synthetic_accounts import SyntheticAccountBusy
from scaffold.crypto import encryption_enabled, decrypt_user_key, set_current_key
from database import get_db
from pydantic import BaseModel, Field

from services.reviewer_fixtures import configure as configure_reviewer_fixtures
from services.railway_ledger import is_staging_web, is_railway_web
from scaffold import railway_production
from scaffold.railway_readiness import pause_production_http
from app.mcp.test_account_tools import _seed as seed_reviewer_fixture
from app.demo import PROFILES as REVIEWER_PROFILES, VERSION as REVIEWER_FIXTURE_VERSION
logger = logging.getLogger(__name__)
configure_reviewer_fixtures(seed_reviewer_fixture, REVIEWER_PROFILES, REVIEWER_FIXTURE_VERSION)

STATIC_DIR = Path(__file__).resolve().parent / "static"


@asynccontextmanager
async def lifespan(app):
    if _railway_staging("STAGING_RAILWAY_PAUSED") or railway_production.candidate_paused():
        # A prepared migration may answer readiness probes only. Even startup
        # seeders can write, so wait to run them until the new site is active.
        yield
        return
    if railway_production.is_production_web():
        from services import railway_ledger
        if not railway_ledger.ready_for_epoch(os.getenv("RECOVERY_LEDGER_EPOCH")):
            raise RuntimeError("Production Railway requires the independent deletion ledger")
    _prepare_database()
    # Ensure system_settings seed rows exist and load/generate the master encryption key
    _bootstrap_system()
    redis_url = os.getenv("REDIS_URL", "")
    if redis_url:
        try:
            from app.event_cache import init as _redis_init
            _redis_init(redis_url)
        except Exception:
            logger.warning("Redis unavailable — running without L2 cache")
    # In test mode the metrics sampler stays off. It calls
    # psutil.cpu_percent(interval=0.5) on its first iteration, which blocks
    # the event loop for 500 ms inside every TestClient lifespan and dominates
    # backend test wall-clock time. Tests cover these functions by calling them
    # directly (see test_admin_metrics.py).
    test_mode = os.getenv("E2E_TEST") == "1"
    metrics_task = None if test_mode or is_railway_web() or os.getenv("SAMPLE_SYSTEM_METRICS", "1") == "0" else _start_metrics_sampler()
    try:
        yield
    finally:
        from app.event_cache import close as _redis_close
        _redis_close()
        if metrics_task:
            metrics_task.cancel()


def _railway_staging(flag):
    return (os.getenv(flag) == "1" and os.getenv("APP_ENV") == "staging"
            and os.getenv("RAILWAY_ENVIRONMENT_ID") == "63ab966c-ebbd-4d19-b695-c76642c7059b"
            and os.getenv("RAILWAY_SERVICE_ID") == "636871ae-f36d-48b4-8475-fcc1f498a227")


def _prepare_database():
    if database.engine.url.drivername.startswith("sqlite"):
        # Test environments use SQLite — skip Alembic, use create_all
        database.Base.metadata.create_all(bind=database.engine)
    else:
        if not is_railway_web() and os.getenv("RUN_MIGRATIONS_ON_STARTUP", "1") != "0":
            # Local PostgreSQL starts without a deploy workflow; run migrations there.
            from alembic.config import Config
            from alembic import command as alembic_command
            cfg = Config(Path(__file__).parent / "alembic.ini")
            alembic_command.upgrade(cfg, "head")
        # One-time migration from SQLite if data/vesting.db exists and PG is empty
        from scaffold.migrate_sqlite_to_pg import maybe_migrate
        maybe_migrate()


def _bootstrap_system():
    """Ensure system_settings seed rows and master key are initialized on every boot."""
    from scaffold.crypto import initialize_master_key, backfill_plaintext_encryption
    from app.content_service import seed_content_if_empty
    from scaffold.oauth.settings import seed_defaults as seed_mcp_defaults
    db = database.SessionLocal()
    try:
        initialize_master_key(db)
    except Exception:
        logger.exception("Failed to bootstrap system settings")
    try:
        backfill_plaintext_encryption(db)
    except Exception:
        logger.exception("Failed to backfill plaintext encryption")
    try:
        from services.vesting import backfill_schedules
        backfill_schedules(db)
    except Exception:
        logger.exception("Failed to store vesting schedules for existing grants")
    try:
        seed_content_if_empty(db)
    except Exception:
        logger.exception("Failed to seed wizard content")
    try:
        # The migration seeds these for an existing database; this covers a
        # fresh one, and the test suite, which builds its schema with
        # create_all and never runs migrations.
        seed_mcp_defaults(db)
    except Exception:
        logger.exception("Failed to seed AI connection settings")
    try:
        # A restore replaces the database wholesale; the deletion tombstones
        # live outside it (#819). Re-applying them here means a resurrected
        # account is re-deleted before the service opens, not discovered
        # later. OPERATIONS.md's restore procedure runs the same check
        # explicitly via `python -m tombstone_reapply`.
        from services.tombstones import apply_tombstones
        if apply_tombstones(db):
            db.commit()
    except Exception:
        db.rollback()
        logger.exception("Failed to apply deletion tombstones")
    finally:
        db.close()


def _sample_metrics():
    """Take a single system metrics snapshot and persist it. Trims stale data."""
    import psutil
    from datetime import datetime, timezone, timedelta
    from sqlalchemy import func, text
    from scaffold.models import SystemMetric, ErrorLog

    db = database.SessionLocal()
    try:
        # Transaction-scoped lock: one replica samples at a time, and a failed
        # sample cannot leave the lock held on a pooled connection.
        if not database._is_sqlite:
            acquired = db.execute(text("SELECT pg_try_advisory_xact_lock(222222222)")).scalar()
            if not acquired:
                return

        cpu = psutil.cpu_percent(interval=0.5)
        mem = psutil.virtual_memory()

        if database._is_sqlite:
            db_path = os.path.join(os.path.dirname(__file__), "data", "vesting.db")
            try:
                db_size = os.path.getsize(db_path)
            except OSError:
                db_size = 0
        else:
            try:
                db_size = db.execute(text("SELECT pg_database_size(current_database())")).scalar() or 0
            except Exception:
                db_size = 0

        error_count = db.query(func.count(ErrorLog.id)).scalar() or 0

        from services import timeline_cache
        from app import event_cache
        cs = timeline_cache.get_stats()
        ri = event_cache.redis_info()

        db.add(SystemMetric(
            cpu_percent=cpu,
            ram_used_mb=mem.used / (1024 * 1024),
            ram_total_mb=mem.total / (1024 * 1024),
            db_size_bytes=db_size,
            error_log_count=error_count,
            cache_l1_hits=cs["l1_hits"],
            cache_l2_hits=cs["l2_hits"],
            cache_misses=cs["misses"],
            cache_l2_key_count=ri.get("timeline_keys") if ri.get("connected") else None,
        ))

        # Purge raw (non-aggregated) rows older than 30 days.
        # Aggregated daily rows are managed separately by _aggregate_old_metrics().
        cutoff = datetime.now(timezone.utc) - timedelta(days=30)
        db.query(SystemMetric).filter(
            SystemMetric.timestamp < cutoff,
            SystemMetric.aggregated == False,
        ).delete(synchronize_session=False)

        from services.error_retention import trim
        trim(db)

        db.commit()
    except Exception:
        logger.exception("System metrics sample failed")
        db.rollback()
    finally:
        db.close()


def _aggregate_old_metrics():
    """Collapse raw metric rows older than 30 days into one aggregated row per UTC day.

    Each completed day in the 30-day → 1-year window is reduced to a single row
    (aggregated=True) holding daily averages/maxima.  Aggregated rows older than
    1 year are purged.  The function is idempotent: days that already have an
    aggregated row just have their remaining raw rows deleted.

    Cache hit/miss counters are stored as cumulative process-lifetime totals and
    have no meaningful per-day interpretation once the raw rows are gone, so they
    are left null on aggregated rows.
    """
    from datetime import datetime, time, timezone, timedelta, date as date_type
    from sqlalchemy import func, text
    from scaffold.models import SystemMetric

    db = database.SessionLocal()
    try:
        if not database._is_sqlite:
            acquired = db.execute(text("SELECT pg_try_advisory_lock(333333333)")).scalar()
            if not acquired:
                return

        now = datetime.now(timezone.utc)
        cutoff_raw = now - timedelta(days=30)
        cutoff_purge = now - timedelta(days=365)

        # Purge aggregated rows older than 1 year
        db.query(SystemMetric).filter(
            SystemMetric.timestamp < cutoff_purge,
            SystemMetric.aggregated == True,
        ).delete(synchronize_session=False)

        # Find distinct UTC days that still have raw rows in the 30-day→1-year window
        days_q = (
            db.query(func.date(SystemMetric.timestamp).label("day"))
            .filter(
                SystemMetric.timestamp < cutoff_raw,
                SystemMetric.timestamp >= cutoff_purge,
                SystemMetric.aggregated == False,
            )
            .group_by(func.date(SystemMetric.timestamp))
            .all()
        )

        for (day,) in days_q:
            day_date = date_type.fromisoformat(str(day))

            # If an aggregated row already exists for this day, just clean up stray raw rows
            already = db.query(SystemMetric).filter(
                SystemMetric.aggregated == True,
                func.date(SystemMetric.timestamp) == day,
            ).first()
            if already:
                db.query(SystemMetric).filter(
                    func.date(SystemMetric.timestamp) == day,
                    SystemMetric.aggregated == False,
                ).delete(synchronize_session=False)
                continue

            rows = db.query(SystemMetric).filter(
                func.date(SystemMetric.timestamp) == day,
                SystemMetric.aggregated == False,
            ).all()
            if not rows:
                continue

            n = len(rows)
            agg_ts = datetime.combine(day_date, time(12, 0), tzinfo=timezone.utc)
            db.add(SystemMetric(
                timestamp=agg_ts,
                aggregated=True,
                cpu_percent=sum(r.cpu_percent for r in rows) / n,
                ram_used_mb=sum(r.ram_used_mb for r in rows) / n,
                ram_total_mb=sum(r.ram_total_mb for r in rows) / n,
                db_size_bytes=max(r.db_size_bytes for r in rows),
                error_log_count=max(r.error_log_count for r in rows),
                # Cumulative cache counters are meaningless without the raw sequence
                cache_l1_hits=None,
                cache_l2_hits=None,
                cache_misses=None,
                cache_l2_key_count=None,
            ))
            db.flush()

            db.query(SystemMetric).filter(
                func.date(SystemMetric.timestamp) == day,
                SystemMetric.aggregated == False,
            ).delete(synchronize_session=False)

        db.commit()
    except Exception:
        logger.exception("Metric aggregation failed")
        raise
    finally:
        if not database._is_sqlite:
            try:
                db.execute(text("SELECT pg_advisory_unlock(333333333)"))
                db.commit()
            except Exception:
                pass
        db.close()


def _start_metrics_sampler():
    """Start background task that samples system metrics every 15 minutes."""
    import asyncio

    async def _loop():
        while True:
            _sample_metrics()
            await asyncio.sleep(15 * 60)

    return asyncio.ensure_future(_loop())


# API routes that are always accessible during maintenance (all HTTP methods).
# /api/report stays open during maintenance: downtime is when people most want
# to report something, and a report touches no encrypted financial table.
_MAINT_ALLOWED_EXACT = frozenset({READINESS_PATH, "/api/status", "/api/config", "/api/sharing/invite-info", "/api/report", "/api/report/with-consent"})
_MAINT_ALLOWED_PREFIX = ("/api/auth/", "/api/admin/", "/api/push/", "/api/notifications/")
# GET /api/me is needed for nav (profile info, is_admin flag).
# Mutating methods on /api/me (DELETE = account deletion) must be blocked —
# account deletion cascades into encrypted financial tables.
_MAINT_ALLOWED_GET_EXACT = frozenset({"/api/me"})


class MaintenanceMiddleware:
    """Block financial API routes while maintenance mode is active in system_settings.

    Uses a 1-second TTL cache so the DB is queried at most once per second per
    replica.  Toggling maintenance from any replica propagates to all others
    within ~1 second automatically.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            from scaffold.maintenance import is_maintenance_active
            if await run_in_threadpool(is_maintenance_active):
                path = scope.get("path", "")
                if path.startswith("/api/"):
                    method = scope.get("method", "GET")
                    allowed = (
                        path in _MAINT_ALLOWED_EXACT
                        or path.startswith(_MAINT_ALLOWED_PREFIX)
                        or (path in _MAINT_ALLOWED_GET_EXACT and method == "GET")
                    )
                    if not allowed:
                        response = JSONResponse(
                            {"detail": "Service temporarily unavailable for maintenance"},
                            status_code=503,
                            headers={
                                "Cache-Control": "no-store, no-cache",
                                "CDN-Cache-Control": "no-store",
                                "Surrogate-Control": "no-store",
                            },
                        )
                        await response(scope, receive, send)
                        return
        await self.app(scope, receive, send)


# Write methods that are blocked on epic-mode fact tables.
_EPIC_WRITE_METHODS = frozenset({"POST", "PUT", "DELETE", "PATCH"})
# Prefixes whose writes are blocked in epic mode (data owned by Epic's systems).
_EPIC_BLOCKED_PREFIXES = ("/api/grants", "/api/prices", "/api/loans", "/api/loan-interest-checkpoints", "/api/import", "/api/changes")
# Prefixes whose writes are always allowed (user-initiated actions).
_EPIC_ALLOWED_PREFIXES = (
    "/api/internal/",
)
# Loan sub-resources that are the user acting on their own position rather
# than a write to the fact table. Named one by one: allowing everything under
# "/api/loans/" let PUT and DELETE on /api/loans/{id}, and POST to
# /api/loans/bulk, straight through the guard that stops POST /api/loans.
_EPIC_ALLOWED_EXACT = frozenset({"/api/loans/regenerate-all-payoff-sales"})
_EPIC_ALLOWED_SUFFIXES = ("/execute-payoff",)


class EpicModeMiddleware:
    """Block writes to fact tables when epic_mode is active.

    Grants, prices, loans, and imports are owned by Epic's systems.
    Sales, loan payments, tax settings, and the cache-invalidation webhook
    remain writable regardless of epic mode.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            method = scope.get("method", "GET")
            if method in _EPIC_WRITE_METHODS:
                path = scope.get("path", "")
                if path.startswith(_EPIC_BLOCKED_PREFIXES):
                    # /api/loans/{id}/execute-payoff and /api/internal/* are user actions
                    allowed = (
                        path.startswith(_EPIC_ALLOWED_PREFIXES)
                        or path in _EPIC_ALLOWED_EXACT
                        or path.endswith(_EPIC_ALLOWED_SUFFIXES)
                    )
                    if not allowed:
                        from scaffold.epic_mode import is_epic_mode
                        if await run_in_threadpool(is_epic_mode):
                            response = JSONResponse(
                                {"detail": "Data is managed externally in this deployment"},
                                status_code=403,
                            )
                            await response(scope, receive, send)
                            return
        await self.app(scope, receive, send)


# A signed-in account's writes, per minute. Far above any real session — a
# wizard save or an import is one request — and far below the rate it takes to
# grow the database on purpose.
_MUTATION_LIMIT = int(os.getenv("MUTATION_RATE_LIMIT", "120"))
_MUTATION_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
# Auth keeps its own limits and has no user to key on yet.
_MUTATION_EXEMPT_PREFIXES = ("/api/auth/",)


class MutationRateLimitMiddleware:
    """Cap how fast one account can write.

    Field length caps and row quotas bound what a single write stores; this
    bounds how many writes arrive. Requests with no user token pass through —
    the endpoints that take them (reports, unsubscribe) carry IP-keyed limits
    of their own.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope["type"] == "http"
            and scope.get("method") in _MUTATION_METHODS
            and scope.get("path", "").startswith("/api/")
            and not scope.get("path", "").startswith(_MUTATION_EXEMPT_PREFIXES)
        ):
            user_id = _user_id_from_scope(scope)
            if user_id is not None:
                from scaffold.rate_limit import check_rate_shared
                try:
                    check_rate_shared(user_id, "mutations", _MUTATION_LIMIT, 60)
                except HTTPException as exc:
                    response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
                    await response(scope, receive, send)
                    return
        await self.app(scope, receive, send)


_WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


def _scope_header(scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", []):
        if key == name:
            return value.decode("latin-1")
    return None


def _origin_allowed(origin: str, scope) -> bool:
    """An Origin is ours when it is a native shell origin, or when its
    host is the host this request arrived on. The scheme is not compared:
    TLS terminates at Caddy/Cloudflare, so the scope's scheme is not the
    public one, while the Host header is."""
    origin = origin.strip().rstrip("/")
    if origin in NATIVE_APP_ORIGINS:
        return True
    from urllib.parse import urlsplit
    parts = urlsplit(origin)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        return False
    host = _scope_header(scope, b"host") or ""
    return parts.netloc.lower() == host.strip().lower()


class OriginCheckMiddleware:
    """Reject cross-origin writes that ride the session cookie (#821).

    SameSite=Lax keeps most browsers from sending the cookie cross-site,
    but the server never checked for itself: the pen test drove a grant
    POST with the session cookie and an `Origin: https://evil.example`
    straight through (201). Bearer-token callers (native shells, MCP
    connectors) are not cookie auth and are untouched, as are requests
    with no Origin/Referer at all (non-browser clients do not send one).
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("method") in _WRITE_METHODS:
            cookie = _scope_header(scope, b"cookie") or ""
            has_session_cookie = any(
                part.strip().partition("=")[0] == "session" and part.strip().partition("=")[2]
                for part in cookie.split(";")
            )
            if has_session_cookie:
                origin = _scope_header(scope, b"origin")
                # An opaque `Origin: null` is NOT treated as no origin:
                # an attacker page can force one cross-site with a
                # `no-referrer` meta tag (or a sandboxed frame), so
                # exempting it would reopen the #821 forged write. It
                # falls through to `_origin_allowed`, which rejects it.
                # Nothing legitimate sends one since the reviewer
                # sign-in page moved to `Referrer-Policy: same-origin`.
                if origin is None:
                    referer = _scope_header(scope, b"referer")
                    if referer:
                        from urllib.parse import urlsplit
                        parts = urlsplit(referer)
                        origin = f"{parts.scheme}://{parts.netloc}" if parts.netloc else None
                if origin is not None and not _origin_allowed(origin, scope):
                    response = JSONResponse(
                        {"detail": "Cross-origin request rejected"},
                        status_code=403,
                    )
                    await response(scope, receive, send)
                    return
        await self.app(scope, receive, send)


def _user_id_from_scope(scope) -> int | None:
    """The signed-in user's id from the request's token, or None."""
    token = EncryptionMiddleware._token_from_scope(scope)
    if not token:
        return None
    try:
        from scaffold.auth import _decode_token
        return int(_decode_token(token)["sub"])
    except Exception:
        return None


class EncryptionMiddleware:
    """Pure ASGI middleware that sets per-user encryption key in contextvar.

    Also calls reload_master_key_if_stale() so key rotations performed on
    any replica propagate automatically within crypto._RELOAD_TTL seconds.
    """

    def __init__(self, app):
        self.app = app
        self._preflight_limiter = anyio.CapacityLimiter(16)

    @staticmethod
    def _token_from_scope(scope) -> str | None:
        """Mirror scaffold.auth._token_from_request against the raw ASGI scope.

        The key has to be set here, in the ASGI context, and not in the
        get_current_user dependency: FastAPI runs sync dependencies in a
        threadpool, which gets a *copy* of the context, so a contextvar written
        there is invisible to the endpoint. A native shell sends a Bearer token
        and no cookie, so reading only the cookie left those requests keyless —
        writing plaintext and reading placeholders for real ciphertext.
        """
        headers = dict(scope.get("headers", []))
        # Both MCP resources authenticate only the connector Bearer. A browser session for
        # another account must not choose a different account's encryption key.
        if scope.get("path") in ("/mcp", "/admin-mcp"):
            scheme, _, credential = headers.get(b"authorization", b"").decode().partition(" ")
            return credential.strip() if scheme.lower() == "bearer" and credential.strip() else None
        cookie_header = headers.get(b"cookie", b"").decode()
        for part in cookie_header.split(";"):
            k, _, v = part.strip().partition("=")
            if k == "session" and v:
                return v
        auth_header = headers.get(b"authorization", b"").decode()
        scheme, _, credential = auth_header.partition(" ")
        if scheme.lower() == "bearer" and credential.strip():
            return credential.strip()
        return None

    @contextmanager
    def _request_context(self, scope):
        from scaffold.crypto import get_current_key, reload_master_key_if_stale
        from scaffold.web_test_accounts import request_workspace
        db = database.SessionLocal()
        set_current_key(None)
        try:
            if encryption_enabled():
                reload_master_key_if_stale(db)
            token = self._token_from_scope(scope)
            with request_workspace(db, token, scope.get('path', ''), scope.get('method', 'GET')) as target:
                if token and encryption_enabled():
                    self._try_set_key(token, db, effective_user_id=target)
                key = get_current_key()
                db.close()
                yield target, key
        finally:
            db.close()
            set_current_key(None)

    async def _guard_worker(self, operation, *args):
        # Retain ownership until the worker completes, including raw asyncio
        # cancellation during entry. AnyIO shielding also covers cancelled scopes.
        task = asyncio.create_task(anyio.to_thread.run_sync(operation, *args, limiter=self._preflight_limiter))
        cancelled = False
        with anyio.CancelScope(shield=True):
            while True:
                try:
                    return await asyncio.shield(task), cancelled
                except asyncio.CancelledError:
                    if task.cancelled():
                        raise
                    cancelled = True

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        from scaffold.synthetic_accounts import SyntheticAccountBusy
        guard = self._request_context(scope)
        try:
            # SQLAlchemy pool waits must not block ASGI. Use a separate worker limiter,
            # separate from FastAPI's sync endpoint pool: queued preflights must
            # not consume every worker needed to finish/release active requests.
            (target, key), cancelled = await self._guard_worker(guard.__enter__)
            try:
                if cancelled:
                    raise asyncio.CancelledError
                if target is not None:
                    scope.setdefault('state', {})['staging_workspace_id'] = target
                set_current_key(key)
                await self.app(scope, receive, send)
            finally:
                _, cancelled_on_exit = await self._guard_worker(guard.__exit__, *sys.exc_info())
                if cancelled_on_exit:
                    raise asyncio.CancelledError
        except HTTPException as exc:
            await JSONResponse({'detail': exc.detail}, status_code=exc.status_code, headers=exc.headers)(scope, receive, send)
        except SyntheticAccountBusy as exc:
            await JSONResponse({'detail': str(exc)}, status_code=409, headers={'Retry-After': '1'})(scope, receive, send)
        finally:
            set_current_key(None)

    def _try_set_key(self, token: str, db=None, *, effective_user_id=None):
        from scaffold.auth import _decode_token
        from scaffold.models import User
        try:
            payload = _decode_token(token)
            user_id = int(payload["sub"])
            token_sv = int(payload.get("sv", 0))
            own_db = db is None
            if own_db:
                db = database.SessionLocal()
            try:
                user = db.get(User, user_id)
                if user and token_sv == int(user.session_version):
                    target = db.get(User, effective_user_id) if effective_user_id is not None else user
                    if target and target.encrypted_key:
                        set_current_key(decrypt_user_key(target.encrypted_key))
            finally:
                if own_db:
                    db.close()
        except Exception:
            pass


def _api_docs_enabled() -> bool:
    """Interactive API docs and the OpenAPI schema are a development aid.

    A deployed environment (staging or production) must not publish the
    full API surface — including the admin API's shape — to anyone who
    asks (#818). Deploys always set DOMAIN and APP_ENV; a local run sets
    neither, so local development keeps the docs.
    """
    if os.getenv("DOMAIN"):
        return False
    return os.getenv("APP_ENV", "").strip().lower() not in {"production", "staging"}


_DOCS_ENABLED = _api_docs_enabled()
_fastapi_app = FastAPI(
    title="Epic Stocks",
    lifespan=lifespan,
    openapi_url="/openapi.json" if _DOCS_ENABLED else None,
    docs_url="/docs" if _DOCS_ENABLED else None,
    redoc_url="/redoc" if _DOCS_ENABLED else None,
)


@_fastapi_app.exception_handler(StaleDataError)
async def stale_write_handler(request: Request, exc: StaleDataError):
    return JSONResponse(status_code=409, content={"detail": "modified_elsewhere"})


@_fastapi_app.exception_handler(SessionRejected)
async def session_rejected_handler(request: Request, exc: SessionRejected):
    # The browser presented a session cookie and it was rejected: tell it
    # to drop both cookies, or the readable auth_hint keeps claiming a
    # session and sign-in becomes an infinite bounce.
    response = JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
    if request.cookies.get("session"):
        clear_session_cookies(response)
    return response


def _is_admin_request(request: Request) -> bool:
    """Return True if the request carries a valid admin session cookie."""
    try:
        from scaffold.auth import _token_from_request, _decode_token, get_admin_emails
        token = _token_from_request(request)
        if not token:
            return False
        payload = _decode_token(token)
        user_id = int(payload["sub"])
        db = database.SessionLocal()
        try:
            from scaffold.models import User
            user = db.get(User, user_id)
            return bool(user and user.email.lower() in get_admin_emails())
        finally:
            db.close()
    except Exception:
        return False


@_fastapi_app.exception_handler(SyntheticAccountBusy)
async def synthetic_account_busy(request: Request, exc: SyntheticAccountBusy):
    return JSONResponse({"detail": str(exc)}, status_code=409, headers={"Retry-After": "1"})


@_fastapi_app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    import secrets
    import traceback as tb
    tb_str = tb.format_exc()
    # Correlation id: handed to the client in the response body and stored on the
    # log row, so a problem report that quotes it lands on this exact traceback.
    error_ref = secrets.token_hex(4)
    logger.error(
        "Unhandled error on %s %s [ref %s]: %s",
        request.method, request.url.path, error_ref, exc, exc_info=True,
    )

    # Persist to error_logs table (best-effort)
    try:
        from scaffold.models import ErrorLog
        user_id = None
        try:
            from scaffold.auth import _token_from_request, _decode_token
            token = _token_from_request(request)
            if token:
                user_id = int(_decode_token(token)["sub"])
        except Exception:
            pass
        db = database.SessionLocal()
        try:
            db.add(ErrorLog(
                method=request.method,
                path=str(request.url.path),
                error_type=type(exc).__name__,
                error_message=str(exc) or type(exc).__name__,
                traceback=tb_str,
                user_id=user_id,
                error_ref=error_ref,
            ))
            db.commit()
        finally:
            db.close()
    except Exception:
        pass

    detail = (str(exc) or type(exc).__name__) if _is_admin_request(request) else "Internal server error"
    return JSONResponse(status_code=500, content={"detail": detail, "error_ref": error_ref})


_fastapi_app.include_router(auth_router.router)
if os.getenv("E2E_TEST") == "1":
    # Test-only stub identity provider (see scaffold/routers/test_idp.py):
    # mounted solely under the E2E gate, and its routes additionally
    # refuse when the process looks like production.
    from scaffold.routers import test_idp as _test_idp
    _fastapi_app.include_router(_test_idp.router)
_fastapi_app.include_router(reviewers.router)
_fastapi_app.include_router(test_users.router)
_fastapi_app.include_router(staging_review.router)
_fastapi_app.include_router(grants.router)
_fastapi_app.include_router(loans.router)
_fastapi_app.include_router(prices.router)
_fastapi_app.include_router(events.router)
_fastapi_app.include_router(flows.router)
_fastapi_app.include_router(import_export.router)
_fastapi_app.include_router(epic_import.router)
_fastapi_app.include_router(trial.router)
_fastapi_app.include_router(product_usage.router)
_fastapi_app.include_router(onboarding.router)
_fastapi_app.include_router(demo.router)
_fastapi_app.include_router(changes.router)
_fastapi_app.include_router(push.router)
_fastapi_app.include_router(admin.router)
_fastapi_app.include_router(backups.router)
_fastapi_app.include_router(plugin_downloads.router)
_fastapi_app.include_router(mcp_setup.router)
_fastapi_app.include_router(public_privacy.router)
_fastapi_app.include_router(notifications.router)
_fastapi_app.include_router(sales.router)
_fastapi_app.include_router(sales.tax_router)
_fastapi_app.include_router(loans.lp_router)
_fastapi_app.include_router(interest_checkpoints.router)
_fastapi_app.include_router(cache_router.router)
_fastapi_app.include_router(tips.router)
_fastapi_app.include_router(sharing.router)
_fastapi_app.include_router(unsubscribe.router)
_fastapi_app.include_router(reports.router)
_fastapi_app.include_router(content.router)
_fastapi_app.include_router(retirement_router)
_fastapi_app.include_router(dashboard_prefs_router)
# The OAuth server and /mcp are registered here, alongside everything else, and
# not later: spa_fallback is mounted at /{path:path} and answers anything it
# catches with index.html and a 200. These paths are not under /api/, so a
# registration that landed after the mount would hand an MCP client HTML.
# Registered unconditionally. Whether AI connections are available is an admin
# setting now, checked per request, so it can be switched without a redeploy —
# and a router that only exists on some boots is the kind of thing that makes a
# 404 impossible to tell apart from a routing bug.
_fastapi_app.include_router(oauth_well_known_router)
_fastapi_app.include_router(oauth_router.router)
_fastapi_app.include_router(oauth_router.admin_router)
_fastapi_app.include_router(oauth_router.api_router)
_fastapi_app.include_router(mcp_transport.router)


def health(railway_commit: str | None = None):
    if railway_commit is None:
        return {"status": "ok"}

    from sqlalchemy import text
    from sqlalchemy.exc import SQLAlchemyError
    from scaffold.railway_readiness import ready
    from services import railway_ledger

    def postgres_ready():
        if database.engine.dialect.name != "postgresql":
            return False
        try:
            with database.engine.connect() as connection:
                return connection.execute(text("SELECT 1")).scalar_one() == 1
        except SQLAlchemyError:
            return False

    headers = {"Cache-Control": "no-store"}
    epoch = os.environ.get("RECOVERY_LEDGER_EPOCH")
    has_railway_ledger = epoch or os.environ.get("RAILWAY_STAGING_LEDGER_TOKEN")
    if (not ready(railway_commit, os.environ, postgres_ready)
            or (railway_ledger.is_staging_web() and has_railway_ledger and not railway_ledger.ready_for_epoch(epoch))
            or (railway_production.is_production_web() and not railway_production.candidate_paused()
                and not railway_ledger.ready_for_epoch(epoch))):
        return JSONResponse({"status": "unready"}, status_code=503, headers=headers)
    return JSONResponse({"status": "ok", "commit": railway_commit}, headers=headers)


def railway_provider_readiness(request: Request):
    # The public canonical health endpoint remains separately origin-authenticated.
    # The provider checks its private healthcheck Host, not a public domain.
    if not provider_probe(request.scope):
        raise HTTPException(status_code=404, detail="Not found")
    if not is_railway_web():
        raise HTTPException(status_code=404, detail="Not found")
    response = health(os.getenv("RAILWAY_GIT_COMMIT_SHA", ""))
    if response.status_code == 200:
        from alembic.config import Config
        from alembic.migration import MigrationContext
        from alembic.script import ScriptDirectory
        from sqlalchemy.exc import SQLAlchemyError
        try:
            script = ScriptDirectory.from_config(Config(str(Path(__file__).parent / "alembic.ini")))
            with database.engine.connect() as connection:
                current = set(MigrationContext.configure(connection).get_current_heads())
            if current == set(script.get_heads()):
                return JSONResponse({"status": "ok"}, headers={"Cache-Control": "no-store"})
        except SQLAlchemyError:
            pass
    return JSONResponse({"status": "unready"}, status_code=503, headers={"Cache-Control": "no-store"})


@_fastapi_app.get(READINESS_PATH)
@_fastapi_app.head(READINESS_PATH)
def health_endpoint(request: Request, railway_commit: str | None = None, check: str | None = None):
    if is_railway_web() and provider_probe(request.scope):
        return railway_provider_readiness(request)
    if check is not None and (check != "database" or len(request.query_params.getlist("check")) != 1):
        return JSONResponse({"detail": "Expected one check=database parameter"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    from scaffold.railway_readiness import production_cutover_probe

    move = production_cutover_probe(request.scope)
    if move:
        from sqlalchemy import text
        from sqlalchemy.exc import SQLAlchemyError

        response = health(railway_commit or "")
        if response.status_code != 200:
            return response
        try:
            with database.engine.connect() as connection:
                name = connection.execute(text("SELECT current_database()")).scalar_one()
        except SQLAlchemyError:
            name = None
        headers = {"Cache-Control": "no-store"}
        if name != f"epic_move_{move}":
            return JSONResponse({"status": "unready"}, status_code=503, headers=headers)
        phase = "held" if railway_production.candidate_paused() else "live"
        return JSONResponse({"status": "ok", "commit": railway_commit, "production_move": move,
                             "phase": phase}, headers=headers)
    if check == "database" and railway_commit is None:
        # Monitors follow the web service across deploys. An explicit commit
        # still goes through the release-specific readiness path.
        commit = os.getenv("RAILWAY_GIT_COMMIT_SHA", "") if is_railway_web() else ""
        response = health(commit)
        return JSONResponse(
            {"status": "ok" if response.status_code == 200 else "unready", "check": "database"},
            status_code=response.status_code,
            headers={"Cache-Control": "no-store"},
        )
    return health(railway_commit)


@_fastapi_app.get("/api/status")
def status():
    """Operational status for the frontend. Always 200; check 'maintenance' field."""
    from scaffold.maintenance import is_maintenance_active
    return {"maintenance": is_maintenance_active()}


@_fastapi_app.get("/api/config")
def client_config(request: Request):
    from app.staging_demo import staging_demo_enabled
    from scaffold.email_sender import email_configured
    from scaffold.email_settings import resend_from
    from scaffold.epic_mode import is_epic_mode
    from scaffold.oauth.settings import mcp_enabled
    return {
        "vapid_public_key": os.environ.get("VAPID_PUBLIC_KEY", ""),
        "email_notifications_available": email_configured(),
        # Only the admin page displays this, and this endpoint takes no auth,
        # so the deployment's sending address is not handed to every visitor.
        "resend_from": resend_from() if _is_admin_request(request) else "",

        "epic_mode": is_epic_mode(),
        # Whether to offer AI connections in Settings at all. Instructions for
        # a feature an admin has switched off are worse than no instructions.
        "ai_connections": mcp_enabled(),
        "staging_demo": staging_demo_enabled(),
    }


@_fastapi_app.get("/api/me")
def current_user_info(user=Depends(get_current_user), db: Session = Depends(get_db)):
    from scaffold.synthetic_accounts import requires_synthetic, account_lock, synthetic_key
    from scaffold.reviewers import identity as reviewer_identity
    if reviewer_identity(user):
        from scaffold.reviewers import account as reviewer_binding, state as reviewer_state
        row = reviewer_binding(db, user)
        status = reviewer_state(row)
        return {'id': user.id, 'email': user.email, 'name': user.name,
                'is_admin': False, 'is_content_admin': False, 'shared_accounts': [],
                'date_of_birth': user.date_of_birth.isoformat() if user.date_of_birth else None,
                'reviewer_account': status,
                'staging_account': {'initialized': True, 'synthetic': True,
                                    'scenario': row.scenario, 'generation': row.generation}}
    from scaffold.test_users import identity as test_user_identity
    if test_user_identity(user):
        from scaffold.test_users import account as test_user_binding, state as test_user_state
        row = test_user_binding(db, user)
        status = test_user_state(row)
        return {'id': user.id, 'email': user.email, 'name': user.name,
                'is_admin': False, 'is_content_admin': False, 'shared_accounts': [],
                'date_of_birth': user.date_of_birth.isoformat() if user.date_of_birth else None,
                'test_user_account': status,
                'staging_account': {'initialized': True, 'synthetic': True,
                                    'scenario': row.scenario, 'generation': row.generation}}
    if requires_synthetic() and not reviewer_identity(user):
        from scaffold.web_test_accounts import browser_binding, workspace_id
        from scaffold.models import User
        with account_lock(db, user.id, shared=True):
            row = browser_binding(db, user.id)
            birthday = None
            if row:
                target = workspace_id(db, user.id)
                with synthetic_key(db, target):
                    fixture = db.get(User, target)
                    birthday = fixture.date_of_birth.isoformat() if fixture.date_of_birth else None
            return {'id': user.id, 'email': user.email, 'name': user.name,
                    'is_admin': bool(user.is_admin), 'is_content_admin': bool(user.is_content_admin),
                    'shared_accounts': [], 'date_of_birth': birthday,
                    'staging_account': {'initialized': bool(row), 'synthetic': bool(row),
                                        'scenario': row.scenario if row else None,
                                        'fixture_version': row.fixture_version if row else None,
                                        'generation': row.generation if row else None}}
    from scaffold.models import Invitation, User as _User
    shared = (
        db.query(Invitation)
        .filter(Invitation.invitee_id == user.id, Invitation.status == "accepted")
        .all()
    )
    shared_accounts = []
    for inv in shared:
        inviter = db.get(_User, inv.inviter_id)
        if inviter:
            shared_accounts.append({
                "invitation_id": inv.id,
                "inviter_name": inviter.name or inviter.email,
                "inviter_email": inviter.email,
            })
    return {
        "id": user.id, "email": user.email, "name": user.name,
        "is_admin": bool(user.is_admin),
        "is_content_admin": bool(user.is_content_admin),
        "shared_accounts": shared_accounts,
        "date_of_birth": user.date_of_birth.isoformat() if user.date_of_birth else None,
    }



class _ProfileUpdate(BaseModel):
    date_of_birth: str | None = Field(default=None, description="ISO date or empty string to clear")


@_fastapi_app.patch("/api/me/profile")
def update_my_profile(
    body: _ProfileUpdate,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Update user-editable profile fields (currently just date_of_birth)."""
    from datetime import date as _date
    if body.date_of_birth is not None:
        if body.date_of_birth == "":
            user.date_of_birth = None
        else:
            try:
                user.date_of_birth = _date.fromisoformat(body.date_of_birth)
            except ValueError:
                raise HTTPException(status_code=422, detail="Invalid date format") from None
    db.commit()
    return {"date_of_birth": user.date_of_birth.isoformat() if user.date_of_birth else None}


@_fastapi_app.post("/api/me/reset", status_code=204)
def reset_my_data(user=Depends(get_current_user), db: Session = Depends(get_db)):
    """Delete all financial data (grants, loans, prices, sales, loan payments) but keep the account."""
    from scaffold.user_deletion import delete_financial_data
    user_id = user.id
    db.expunge_all()  # the deletes below are raw SQL; drop stale ORM state first
    delete_financial_data(db, user_id)
    db.commit()


@_fastapi_app.delete("/api/me", status_code=204)
def delete_my_account(user=Depends(get_current_user), db: Session = Depends(get_db)):
    """Permanently delete account and all associated data."""
    from scaffold.user_deletion import delete_user
    user_id = user.id
    db.expunge_all()
    delete_user(db, user_id)
    db.commit()


_STATIC_ROOT = STATIC_DIR.resolve()


def spa_fallback(path: str):
    """Serve a static file, else index.html so client-side routes deep-link.

    Defined unconditionally (and registered below only in production, where the
    build exists) so its behaviour stays testable without a built frontend.
    """
    # An /api path that reached the catch-all matched no router, so it does not
    # exist. Serving index.html for it would answer a mistyped endpoint with
    # 200 and an HTML body, which is a confusing way to debug a client.
    if path.startswith("api/"):
        raise HTTPException(status_code=404, detail="Not found")
    file = (STATIC_DIR / path).resolve()
    if file.is_file() and str(file).startswith(str(_STATIC_ROOT) + os.sep):
        return FileResponse(file)
    return FileResponse(STATIC_DIR / "index.html")


# Serve React build if the static directory exists (production)
if STATIC_DIR.is_dir():
    _fastapi_app.mount("/assets", StaticFiles(directory=STATIC_DIR / "assets"), name="assets")
    _fastapi_app.get("/{path:path}")(spa_fallback)


# ── Request body ceilings ───────────────────────────────────────────────────
# One megabyte covers every JSON endpoint in the app with room to spare. The
# multipart endpoints are the exceptions, and their ceiling is the sum of the
# files each one accepts (5 MB apiece, enforced again per file in the handler)
# plus a megabyte of part headers and boundaries.
#
# Caddy carries the same ceiling in front of the app; this is the copy that
# still applies when something reaches the container directly, and the one
# that can differ per path.
_MB = 1024 * 1024
_FILE_MB = 5 * _MB

_BODY_LIMITS: tuple[tuple[str, int], ...] = (
    # analyze and diff each take share_csv + statement_pdf + one more file
    ("/api/epic-import/", 3 * _FILE_MB + _MB),
    # share_csv + statement_pdf, and unauthenticated, so no more than it needs
    ("/api/trial/analyze", 2 * _FILE_MB + _MB),
    ("/api/import/excel", _FILE_MB + _MB),
    ("/api/report/with-consent", 14 * _MB),
)
_DEFAULT_BODY_LIMIT = _MB


# Origins the native shells load their bundle from. A WebView serves the app
# from a local origin rather than from this server, so its requests are
# cross-origin and need CORS; these strings come from capacitor.config.ts in
# this repo, not from the deployment, which is why they are constants and not
# env vars. The PWA is deliberately absent: it is served from the same origin
# as the API, so it never reaches CORS at all.
NATIVE_APP_ORIGINS = [
    "capacitor://localhost",  # iOS (WKWebView)
    "https://localhost",      # Android
]

# Wrap FastAPI app: CORS outermost so preflights are answered and CORS headers
# reach even the early responses from the body-size, maintenance and epic-mode
# guards — without them a native client sees an opaque network error instead of
# the actual status. Then the body ceiling, which has to come before anything
# that reads the body, then maintenance, epic-mode guard, the cross-origin
# check on cookie-authenticated writes, the per-account write limit, and
# encryption.
#
# allow_credentials stays False: native clients authenticate with a Bearer
# token, never a cookie, so there is no reason to let a cross-origin caller
# send or receive credentials.
app = CORSMiddleware(
    BodyLimitMiddleware(
        MaintenanceMiddleware(
            EpicModeMiddleware(
                OriginCheckMiddleware(MutationRateLimitMiddleware(EncryptionMiddleware(_fastapi_app)))
            )
        ),
        limits=_BODY_LIMITS,
        default=_DEFAULT_BODY_LIMIT,
    ),
    allow_origins=NATIVE_APP_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


if _railway_staging("STAGING_RAILWAY_PAUSED"):
    from scaffold.railway_readiness import pause_http

    app = pause_http(app)


# These wrappers are a no-op on the retained Hetzner services.
# The security response policy is outermost, including origin rejection and
# recovery pause responses. Origin verification precedes CORS and body parsing.
app = BodyLimitMiddleware(app, preflight_only=True)
app = RailwayHTTPPolicyMiddleware(RailwayOriginMiddleware(app, is_staging_web), is_staging_web)

# The production candidate hold is not the ordinary admin maintenance switch.
# Keep all public routes closed until final recovery and activation are authorized.
app = RailwayHTTPPolicyMiddleware(
    RailwayOriginMiddleware(
        pause_production_http(app), railway_production.is_production_web,
        canonical_host=railway_production.CANONICAL_HOST,
        origin_digest=railway_production.ORIGIN_DIGEST,
        previous_digest=railway_production.PREVIOUS_DIGEST,
    ), railway_production.is_production_web,
)
