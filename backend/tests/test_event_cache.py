import json
from unittest.mock import MagicMock
import app.event_cache as ec


def test_get_returns_none_without_redis():
    assert ec._cache.client is None
    assert ec.get(1, "abc") is None


def test_put_noop_without_redis():
    ec.put(1, "abc", [{"event_type": "Vesting"}])  # must not raise


def test_schedule_recompute_noop_without_redis():
    ec.schedule_recompute(1)  # must not raise or spawn thread


def test_schedule_fan_out_noop_without_redis():
    ec.schedule_fan_out()  # must not raise


def test_get_returns_cached_timeline():
    from datetime import datetime
    mock_redis = MagicMock()
    # Dates are stored as "YYYY-MM-DD" strings; get() must deserialize them back to datetime
    timeline = [{"event_type": "Vesting", "date": "2021-01-01"}]

    ec._cache.client = mock_redis
    try:
        ec.put(42, "hash123", timeline)
        mock_redis.get.return_value = mock_redis.setex.call_args.args[2]
        result = ec.get(42, "hash123")
        assert result[0]["event_type"] == "Vesting"
        assert result[0]["date"] == datetime(2021, 1, 1)
        mock_redis.get.assert_called_once_with(ec._key(42, "hash123"))
    finally:
        ec._cache.client = None


def test_get_returns_none_on_cache_miss():
    mock_redis = MagicMock()
    mock_redis.get.return_value = None

    ec._cache.client = mock_redis
    try:
        assert ec.get(42, "hash123") is None
    finally:
        ec._cache.client = None


def test_put_stores_serialized_timeline():
    mock_redis = MagicMock()
    timeline = [{"event_type": "Vesting", "date": "2021-01-01"}]

    ec._cache.client = mock_redis
    try:
        ec.put(42, "hash123", timeline)
        mock_redis.setex.assert_called_once()
        args = mock_redis.setex.call_args[0]
        assert args[0] == ec._key(42, "hash123")
        assert args[1] == ec._TTL
        assert json.loads(args[2].split(b"\n", 1)[1]) == timeline
    finally:
        ec._cache.client = None


def test_get_returns_none_on_redis_error():
    mock_redis = MagicMock()
    mock_redis.get.side_effect = Exception("Connection refused")

    ec._cache.client = mock_redis
    try:
        assert ec.get(42, "hash123") is None  # graceful degradation
    finally:
        ec._cache.client = None


def test_put_silently_fails_on_redis_error():
    mock_redis = MagicMock()
    mock_redis.setex.side_effect = Exception("Connection refused")

    ec._cache.client = mock_redis
    try:
        ec.put(42, "hash123", [])  # must not raise
    finally:
        ec._cache.client = None


# ── Scheduling: coalescing and bounded threads ───────────────────────────────

def _wait_until(cond, timeout=5.0, what="condition"):
    import time
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cond():
            return
        time.sleep(0.01)
    raise AssertionError(f"timed out waiting for {what}")


def _drain(timeout=5.0):
    """Wait for the dispatcher to take and finish the queued batch."""
    def _idle():
        with ec._queue_lock:
            return not ec._pending and not ec._fan_out_pending
    _wait_until(_idle, timeout, "the queue to drain")


class _Scheduler:
    """Runs the module against a stub Redis and records recomputes."""

    def __enter__(self):
        self.calls = []
        self._real = ec._do_recompute
        ec._do_recompute = self.calls.append
        ec._cache.client = MagicMock()
        return self

    def __exit__(self, *exc):
        _drain()
        ec._do_recompute = self._real
        ec._cache.client = None
        with ec._queue_lock:
            ec._pending.clear()
            ec._fan_out_pending = False


def test_repeated_recomputes_for_one_user_coalesce():
    import threading
    before = threading.active_count()
    with _Scheduler() as s:
        # Hold the queue so every call lands in the same batch.
        with ec._queue_lock:
            for _ in range(100):
                ec._pending.add(7)
                ec._start_dispatcher_locked()
                ec._wake.set()
        _drain()
        _wait_until(lambda: s.calls, what="the recompute to run")
        assert s.calls == [7]
    # One dispatcher plus the bounded pool — never one thread per call.
    assert threading.active_count() - before <= ec._MAX_WORKERS + 1


def test_many_schedule_calls_do_not_spawn_a_thread_each():
    import threading
    before = threading.active_count()
    with _Scheduler():
        for uid in range(100):
            ec.schedule_recompute(uid)
        for _ in range(100):
            ec.schedule_fan_out()
        _drain()
    assert threading.active_count() - before <= ec._MAX_WORKERS + 1


def test_fan_out_reads_the_user_list_once_per_batch():
    lookups = []

    def _users():
        lookups.append(1)
        return [1, 2, 3]

    real = ec._all_user_ids
    ec._all_user_ids = _users
    try:
        with _Scheduler() as s:
            with ec._queue_lock:
                for _ in range(50):
                    ec._fan_out_pending = True
                    ec._start_dispatcher_locked()
                    ec._wake.set()
            _drain()
            _wait_until(lambda: len(s.calls) == 3, what="the fan-out to run")
            assert len(lookups) == 1
            assert sorted(s.calls) == [1, 2, 3]
    finally:
        ec._all_user_ids = real


def test_dispatcher_survives_a_failing_user_lookup():
    def _boom():
        raise RuntimeError("db down")

    real = ec._all_user_ids
    ec._all_user_ids = _boom
    try:
        with _Scheduler() as s:
            ec.schedule_fan_out()
            ec.schedule_recompute(9)
            _drain()
            _wait_until(lambda: 9 in s.calls, what="the recompute after a failed lookup")
    finally:
        ec._all_user_ids = real


def test_price_changes_recompute_only_their_owner(client):
    """A price row belongs to one user, so it never triggers an all-user fan-out."""
    from unittest.mock import patch
    from tests.conftest import register_user
    register_user(client)
    with patch("app.event_cache.schedule_fan_out") as fan_out, \
         patch("app.event_cache.schedule_recompute") as recompute:
        resp = client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 5.0})
    assert resp.status_code == 201
    fan_out.assert_not_called()
    recompute.assert_called_once()


def test_background_recompute_round_trips_encrypted_account(client, db_session, monkeypatch):
    from scaffold.crypto import get_current_key
    from scaffold.models import User
    from tests.conftest import register_user, user_key
    from tests.test_mcp_tools import GRANT, PRICES, LOAN
    from app.calculation_inputs import load_calculation_inputs
    from services import timeline_cache

    register_user(client)
    assert client.post("/api/grants", json=GRANT).status_code == 201
    for price in PRICES:
        assert client.post("/api/prices", json=price).status_code == 201
    assert client.post("/api/loans", json=LOAN).status_code == 201
    user = db_session.query(User).one()
    monkeypatch.setattr(timeline_cache, "_cache", {})
    with user_key(user):
        inputs = load_calculation_inputs(user, db_session)
        expected = inputs.timeline()
    assert expected and expected[-1]["cum_shares"] == GRANT["shares"]
    timeline_cache._cache.clear()
    redis = MagicMock()
    monkeypatch.setattr(ec._cache, "client", redis)
    ec._do_recompute(user.id)
    assert get_current_key() is None
    redis.setex.assert_called_once()
    key, ttl, payload = redis.setex.call_args.args
    assert ttl == ec._TTL
    redis.get.return_value = payload
    with user_key(user):
        assert inputs.timeline() == expected
    redis.get.assert_called_once_with(key)
    redis.setex.assert_called_once()


def test_background_failure_clears_key_and_does_not_publish(client, monkeypatch):
    from scaffold.crypto import get_current_key
    from tests.conftest import register_user, seed_grant

    register_user(client)
    seed_grant(client)
    uid = client.get("/api/me").json()["id"]
    redis = MagicMock()
    monkeypatch.setattr(ec._cache, "client", redis)
    compute = MagicMock(side_effect=ValueError("synthetic calculation failure"))
    monkeypatch.setattr("app.core.compute_timeline", compute)
    ec._do_recompute(uid)
    compute.assert_called_once()
    assert get_current_key() is None
    redis.setex.assert_not_called()
    ec._do_recompute(uid + 1)
    compute.assert_called_once()
    redis.setex.assert_not_called()


def test_cold_outage_then_queued_recompute_and_cache_hit(monkeypatch):
    from unittest.mock import Mock

    import redis

    down, up = MagicMock(), MagicMock()
    down.ping.side_effect = redis.ConnectionError("offline")
    factory = Mock(side_effect=[down, up])
    monkeypatch.setattr(redis.Redis, "from_url", factory)
    clock = Mock(return_value=100.0)
    monkeypatch.setattr("scaffold.redis_connection.monotonic", clock)
    published = []

    def publish(uid):
        ec.put(uid, "current", [{"shares": 2}])
        published.append(uid)

    monkeypatch.setattr(ec, "_do_recompute", publish)
    try:
        ec.init("redis://fixture.invalid")
        assert ec.get(7, "current") is None
        ec.schedule_recompute(7)
        assert factory.call_count == 1
        clock.return_value += 61
        assert ec.get(7, "current") is None
        _wait_until(lambda: ec._cache.client is up, what="Redis reconnect")
        ec.schedule_recompute(7)
        assert factory.call_count == 2
        _wait_until(lambda: published, what="recompute after Redis recovery")
        assert published == [7]
        key, ttl, payload = up.setex.call_args.args
        assert (key, ttl) == (ec._key(7, "current"), ec._TTL)
        up.get.return_value = payload
        assert ec.get(7, "current") == [{"shares": 2}]
        down.close.assert_called_once()
    finally:
        ec.close()
    clock.return_value += 61
    assert ec.get(7, "current") is None
    assert factory.call_count == 2
    up.close.assert_called_once()


def test_close_during_reconnect_discards_late_client(monkeypatch):
    import redis
    import threading

    started, release, closed = threading.Event(), threading.Event(), threading.Event()
    up = MagicMock()
    up.close.side_effect = closed.set

    def ping():
        started.set()
        assert release.wait(5)

    up.ping.side_effect = ping
    factory = MagicMock(side_effect=[redis.ConnectionError("offline"), up])
    monkeypatch.setattr(redis.Redis, "from_url", factory)
    monkeypatch.setattr("scaffold.redis_connection.monotonic", lambda: 100.0)
    ec.init("redis://fixture.invalid")
    monkeypatch.setattr("scaffold.redis_connection.monotonic", lambda: 130.0)
    try:
        assert ec.redis_info() == {"connected": False}
        assert started.wait(5)
    finally:
        ec.close()
        release.set()
    assert closed.wait(5)
    assert ec._cache.client is None
    assert ec.redis_info() == {"connected": False}
    assert factory.call_count == 2


def test_encrypted_worker_recovers_after_key_read_failure(client, monkeypatch):
    from scaffold.crypto import get_current_key
    from tests.conftest import register_user, seed_grant

    register_user(client)
    seed_grant(client)
    uid = client.get("/api/me").json()["id"]
    redis = MagicMock()
    monkeypatch.setattr(ec._cache, "client", redis)
    with monkeypatch.context() as failure:
        decrypt = MagicMock(side_effect=ValueError("fictional unreadable key"))
        failure.setattr("scaffold.crypto.decrypt_user_key", decrypt)
        ec._do_recompute(uid)
        decrypt.assert_called_once()
        redis.setex.assert_not_called()
        assert get_current_key() is None
    ec._do_recompute(uid)
    redis.setex.assert_called_once()
    assert get_current_key() is None


def test_cache_rejects_wrong_account_hash_and_unreadable_payload(monkeypatch):
    redis = MagicMock()
    monkeypatch.setattr(ec._cache, "client", redis)
    ec.put(7, "first", [{"date": "2020-01-01"}])
    redis.get.return_value = redis.setex.call_args.args[2]
    assert ec.get(8, "first") is None
    assert ec.get(7, "second") is None
    for malformed in (b"{}", b"not json", b"[null]", b'[{"source":null}]', b'[{"date":"2020-02-31"}]'):
        redis.get.return_value = ec._checksum(ec._key(7, "first"), malformed) + b"\n" + malformed
        assert ec.get(7, "first") is None


def test_events_api_and_mcp_recover_when_cache_repair_fails(client, monkeypatch):
    from services import timeline_cache
    from tests.conftest import register_user
    from tests.test_mcp_tools import Mcp, seed

    register_user(client)
    seed(client)
    mcp = Mcp(client)
    monkeypatch.setattr(timeline_cache, "_cache", {})
    expected = client.get("/api/events").json()
    expected_tool = mcp.call("list_events")
    assert expected and len(expected) == expected_tool["matched"]
    redis = MagicMock()
    monkeypatch.setattr(ec._cache, "client", redis)
    redis.get.return_value = b"[]"
    redis.setex.side_effect = ConnectionError("temporary outage")
    timeline_cache._cache.clear()
    assert client.get("/api/events").json() == expected
    redis.setex.assert_called_once()
    timeline_cache._cache.clear()
    redis.setex.side_effect = None
    assert mcp.call("list_events") == expected_tool
    assert redis.setex.call_count == 2
    redis.get.return_value = redis.setex.call_args.args[2]
    timeline_cache._cache.clear()
    assert client.get("/api/events").json() == expected
    assert redis.setex.call_count == 2


def test_dispatcher_processes_next_batch_after_worker_error(monkeypatch):
    import threading

    started, resume, finished = threading.Event(), threading.Event(), threading.Event()
    calls = []

    def worker(uid):
        calls.append(uid)
        if uid == 17:
            started.set()
            resume.wait(5)
            raise RuntimeError("synthetic worker failure")
        finished.set()

    monkeypatch.setattr(ec._cache, "client", MagicMock())
    monkeypatch.setattr(ec, "_do_recompute", worker)
    ec.schedule_recompute(17)
    try:
        assert started.wait(5)
        for _ in range(10):
            ec.schedule_recompute(18)
    finally:
        resume.set()
    assert finished.wait(5)
    assert calls == [17, 18]
