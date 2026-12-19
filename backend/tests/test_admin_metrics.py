"""Tests for admin metrics endpoints and the metrics sampler."""
import sys
import os
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tests.conftest import register_user

ADMIN_EMAIL = "admin@example.com"


def _admin_env():
    return patch.dict(os.environ, {"ADMIN_EMAIL": ADMIN_EMAIL})


def _register_admin(client):
    client.post("/api/auth/test-login", json={"email": ADMIN_EMAIL})


# ============================================================
# METRICS HISTORY
# ============================================================

def test_metrics_returns_list(client):
    """Metrics endpoint returns a list (may be non-empty due to startup sampler)."""
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/metrics")
        assert resp.status_code == 200
        assert isinstance(resp.json(), list)


def test_metrics_requires_admin(client):
    with _admin_env():
        register_user(client, "regular@test.com")
        resp = client.get("/api/admin/metrics")
        assert resp.status_code == 403


def test_metrics_requires_auth(client):
    resp = client.get("/api/admin/metrics")
    assert resp.status_code == 401


def test_metrics_returns_correct_fields(client, db_session):
    from scaffold.models import SystemMetric
    from datetime import datetime, timezone

    with _admin_env():
        _register_admin(client)

        row = SystemMetric(
            timestamp=datetime.now(timezone.utc),
            cpu_percent=42.5,
            ram_used_mb=1024.0,
            ram_total_mb=8192.0,
            db_size_bytes=9000000,
            error_log_count=3,
        )
        db_session.add(row)
        db_session.commit()

        resp = client.get("/api/admin/metrics?hours=72")
        assert resp.status_code == 200
        data = resp.json()
        # At least our row should be present
        assert len(data) >= 1
        # Find our specific row by cpu_percent
        our_rows = [d for d in data if d["cpu_percent"] == 42.5]
        assert len(our_rows) == 1
        r = our_rows[0]
        assert r["ram_used_mb"] == 1024.0
        assert r["ram_total_mb"] == 8192.0
        assert r["db_size_bytes"] == 9000000
        assert r["error_log_count"] == 3
        assert "timestamp" in r


def test_metrics_hours_filter_excludes_old(client, db_session):
    from scaffold.models import SystemMetric
    from datetime import datetime, timezone, timedelta

    with _admin_env():
        _register_admin(client)

        now = datetime.now(timezone.utc)
        # Add a very old row (should be excluded)
        db_session.add(SystemMetric(
            timestamp=now - timedelta(hours=100),
            cpu_percent=99.9, ram_used_mb=600.0, ram_total_mb=8192.0,
            db_size_bytes=2000, error_log_count=0,
        ))
        db_session.commit()

        resp = client.get("/api/admin/metrics?hours=24")
        data = resp.json()
        # The old row (cpu=99.9) must NOT appear
        old_rows = [d for d in data if d["cpu_percent"] == 99.9]
        assert len(old_rows) == 0


def test_metrics_ordered_by_timestamp(client, db_session):
    from scaffold.models import SystemMetric
    from datetime import datetime, timezone, timedelta

    with _admin_env():
        _register_admin(client)

        now = datetime.now(timezone.utc)
        for i in range(3):
            db_session.add(SystemMetric(
                timestamp=now - timedelta(hours=72 - i),  # push to end of 72h window
                cpu_percent=float(i * 10),
                ram_used_mb=100.0, ram_total_mb=8192.0,
                db_size_bytes=1000, error_log_count=0,
            ))
        db_session.commit()

        resp = client.get("/api/admin/metrics?hours=72")
        data = resp.json()
        # All returned rows must be in ascending timestamp order
        timestamps = [d["timestamp"] for d in data]
        assert timestamps == sorted(timestamps)


# ============================================================
# DB TABLES
# ============================================================

def test_db_tables_returns_empty_for_sqlite(client):
    """SQLite environments return an empty list (no pg_tables)."""
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/db-tables")
        assert resp.status_code == 200
        # Test env uses SQLite, so returns []
        assert resp.json() == []


def test_db_tables_requires_admin(client):
    with _admin_env():
        register_user(client, "regular2@test.com")
        resp = client.get("/api/admin/db-tables")
        assert resp.status_code == 403


def test_db_tables_requires_auth(client):
    resp = client.get("/api/admin/db-tables")
    assert resp.status_code == 401


# ============================================================
# ADMIN STATS — NEW FIELDS
# ============================================================

def test_admin_stats_includes_system_fields(client):
    """AdminStats response includes cpu_percent, ram_used_mb, ram_total_mb."""
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/stats")
        assert resp.status_code == 200
        data = resp.json()
        assert "cpu_percent" in data
        assert "ram_used_mb" in data
        assert "ram_total_mb" in data
        # Values are either null (no metrics yet) or numeric
        for key in ("cpu_percent", "ram_used_mb", "ram_total_mb"):
            assert data[key] is None or isinstance(data[key], (int, float))


def test_admin_stats_shows_latest_metric(client, db_session):
    """AdminStats returns values from the most recent SystemMetric row."""
    from scaffold.models import SystemMetric
    from datetime import datetime, timezone, timedelta

    with _admin_env():
        _register_admin(client)

        # Insert a row far in the future so it's always the latest
        future = datetime.now(timezone.utc) + timedelta(hours=1)
        db_session.add(SystemMetric(
            timestamp=future,
            cpu_percent=77.0, ram_used_mb=5000.0, ram_total_mb=8192.0,
            db_size_bytes=3000, error_log_count=0,
        ))
        db_session.commit()

        resp = client.get("/api/admin/stats")
        data = resp.json()
        assert data["cpu_percent"] == 77.0
        assert data["ram_used_mb"] == 5000.0
        assert data["ram_total_mb"] == 8192.0


# ============================================================
# SAMPLE METRICS FUNCTION
# ============================================================

def test_sample_metrics_creates_row(setup_db):
    """_sample_metrics() persists a SystemMetric row."""
    import database
    from main import _sample_metrics
    from scaffold.models import SystemMetric

    db = database.SessionLocal()
    try:
        before = db.query(SystemMetric).count()
        db.close()
    except Exception:
        db.close()
        raise

    _sample_metrics()

    db2 = database.SessionLocal()
    try:
        after = db2.query(SystemMetric).count()
    finally:
        db2.close()

    assert after > before


def test_sample_metrics_trims_error_logs(setup_db):
    """_sample_metrics() trims error_logs to at most 500 entries."""
    import database
    from main import _sample_metrics
    from scaffold.models import ErrorLog
    from datetime import datetime, timezone, timedelta

    now = datetime.now(timezone.utc)
    db = database.SessionLocal()
    try:
        for i in range(510):
            db.add(ErrorLog(
                timestamp=now - timedelta(seconds=510 - i),
                method="GET", path="/test",
                error_type="TestError", error_message="msg",
            ))
        db.commit()
    finally:
        db.close()

    _sample_metrics()

    db2 = database.SessionLocal()
    try:
        count = db2.query(ErrorLog).count()
    finally:
        db2.close()

    assert count <= 500


def test_sample_metrics_cleans_old_metrics(setup_db):
    """_sample_metrics() removes metric rows older than 30 days."""
    import database
    from main import _sample_metrics
    from scaffold.models import SystemMetric
    from datetime import datetime, timezone, timedelta

    sentinel_cpu = -999.0  # impossible in real usage; identifies our old row
    db = database.SessionLocal()
    try:
        db.add(SystemMetric(
            timestamp=datetime.now(timezone.utc) - timedelta(days=35),
            cpu_percent=sentinel_cpu, ram_used_mb=100.0, ram_total_mb=8192.0,
            db_size_bytes=100, error_log_count=0,
        ))
        db.commit()
    finally:
        db.close()

    _sample_metrics()

    db2 = database.SessionLocal()
    try:
        remaining = db2.query(SystemMetric).filter(SystemMetric.cpu_percent == sentinel_cpu).first()
    finally:
        db2.close()

    assert remaining is None


class _RecordingSession:
    """Stands in for a PostgreSQL session; fails the sample after the lock is taken."""

    def __init__(self):
        self.sql, self.rolled_back, self.closed = [], False, False

    def execute(self, stmt):
        self.sql.append(str(stmt))

        class _R:
            def scalar(self_inner):
                return True
        return _R()

    def query(self, *a, **k):
        raise RuntimeError("simulated database failure")

    def rollback(self):
        self.rolled_back = True

    def close(self):
        self.closed = True


def test_sample_metrics_lock_cannot_leak_onto_pooled_connection(caplog):
    """A failed PostgreSQL sample logs, rolls back and never holds a session-level lock."""
    import database
    import main

    fake = _RecordingSession()
    with patch.object(database, "_is_sqlite", False), \
            patch.object(database, "SessionLocal", lambda: fake), \
            caplog.at_level("ERROR", logger="main"):
        main._sample_metrics()

    assert any("pg_try_advisory_xact_lock(222222222)" in s for s in fake.sql)
    assert not any("pg_try_advisory_lock(222222222)" in s or "pg_advisory_unlock(222222222)" in s for s in fake.sql)
    assert fake.rolled_back and fake.closed
    assert "System metrics sample failed" in caplog.text


def test_sample_metrics_recovers_after_failure(setup_db):
    """One failed sample does not stop the next one from being written."""
    import database
    from main import _sample_metrics
    from scaffold.models import SystemMetric

    with patch("psutil.virtual_memory", side_effect=RuntimeError("boom")):
        _sample_metrics()

    db = database.SessionLocal()
    try:
        before = db.query(SystemMetric).count()
    finally:
        db.close()

    _sample_metrics()

    db = database.SessionLocal()
    try:
        assert db.query(SystemMetric).count() == before + 1
    finally:
        db.close()


# ============================================================
# DB TABLES — POSTGRESQL CATALOG PATH
# ============================================================

@pytest.fixture()
def pg_engine():
    """A real PostgreSQL engine from the CI service (TEST_POSTGRES_URL);
    skips everywhere else, including local SQLite runs."""
    url = os.getenv("TEST_POSTGRES_URL")
    if not url:
        pytest.skip("TEST_POSTGRES_URL is supplied by the PostgreSQL CI service")
    from database import Base
    engine = create_engine(url)
    Base.metadata.create_all(engine)
    yield engine
    Base.metadata.drop_all(engine)
    engine.dispose()


def test_db_tables_reads_the_postgres_catalog(pg_engine, monkeypatch):
    """On PostgreSQL the endpoint reports real catalog rows: the app's
    own tables appear with positive sizes, ordered largest first. The
    SQLite shortcut is bypassed by pointing the module flag at the PG
    engine's session, exactly as a PG deployment runs it."""
    import database
    from scaffold.models import User
    from scaffold.routers.admin import admin_db_tables

    monkeypatch.setattr(database, "_is_sqlite", False)
    factory = sessionmaker(bind=pg_engine)
    admin = User(email="catalog-admin@example.invalid", provider_name="test",
                 google_id="catalog-admin")
    with factory() as db:
        rows = admin_db_tables(admin=admin, db=db)
    names = {r.table_name for r in rows}
    assert "users" in names
    assert "invalidated_sessions" in names
    users_row = next(r for r in rows if r.table_name == "users")
    assert users_row.size_bytes > 0
    assert users_row.row_estimate >= 0
    sizes = [r.size_bytes for r in rows]
    assert sizes == sorted(sizes, reverse=True)


def test_db_tables_catalog_failure_is_unavailable_not_an_empty_catalog(client, monkeypatch):
    """A catalog read failure must not be presented as the SQLite empty state."""
    import database

    with _admin_env():
        _register_admin(client)
        # The isolated SQLite database cannot execute PostgreSQL catalog SQL.
        # Simulate a failing catalog query without touching a live database.
        monkeypatch.setattr(database, "_is_sqlite", False)
        response = client.get("/api/admin/db-tables")
        assert response.status_code == 503
        assert response.json() == {"detail": "Database table breakdown unavailable"}
