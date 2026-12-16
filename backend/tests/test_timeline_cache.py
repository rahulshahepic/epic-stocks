from datetime import datetime
import services.timeline_cache as tc


def _grants():
    return [{
        "year": 2020, "type": "RSU", "shares": 100, "price": 0.0,
        "vest_start": datetime(2021, 1, 1), "periods": 4,
        "exercise_date": datetime(2020, 6, 1), "dp_shares": 0,
        "vesting": [(datetime(2021 + i, 1, 1), 25) for i in range(4)],
    }]


def _prices():
    return [
        {"date": datetime(2020, 1, 1), "price": 10.0},
        {"date": datetime(2021, 1, 1), "price": 20.0},
    ]


def test_cache_hit_returns_equal_content():
    tc._cache.clear()
    result1 = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
    result2 = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
    # Returns copies (not the same object) so callers can mutate without corrupting cache
    assert result1 is not result2
    assert result1 == result2


def test_cache_hit_mutations_do_not_corrupt_cache():
    """Callers that append to the list or mutate event dicts must not corrupt the cache."""
    tc._cache.clear()
    result1 = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
    original_len = len(result1)
    original_cum_shares = result1[-1]["cum_shares"]

    # Simulate what _enrich_timeline and _compute_payoff_sale do:
    result1.append({"event_type": "Sale", "vested_shares": -999})
    result1[-2]["cum_shares"] = -1  # mutate a field on a returned event dict

    result2 = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
    assert len(result2) == original_len, "append to returned list must not grow the cache"
    assert result2[-1]["cum_shares"] == original_cum_shares, (
        "mutating a returned event dict must not corrupt cached cum_shares"
    )


def test_cache_miss_on_changed_data():
    tc._cache.clear()
    result1 = tc.get_timeline(1, _grants(), _prices(), [], 10.0)

    prices2 = _prices() + [{"date": datetime(2022, 1, 1), "price": 30.0}]
    result2 = tc.get_timeline(1, _grants(), prices2, [], 10.0)

    assert result1 is not result2
    assert len(result2) > len(result1)


def test_different_users_isolated():
    tc._cache.clear()
    r1 = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
    r2 = tc.get_timeline(2, _grants(), _prices(), [], 10.0)
    # Different user_id — separate cache entries, but equal content
    assert r1 is not r2
    assert r1 == r2


def test_cache_stores_one_entry_per_user():
    tc._cache.clear()
    tc.get_timeline(1, _grants(), _prices(), [], 10.0)
    assert len(tc._cache) == 1

    prices2 = _prices() + [{"date": datetime(2022, 1, 1), "price": 30.0}]
    tc.get_timeline(1, _grants(), prices2, [], 10.0)
    assert len(tc._cache) == 1  # old entry replaced, not accumulated


def test_redis_l2_cache_hit():
    """Timeline served from Redis without recomputing."""
    from unittest.mock import MagicMock
    import app.event_cache as ec

    mock_redis = MagicMock()
    cached_tl = [{"event_type": "Vesting", "cum_shares": 100}]
    key = tc._hash(_grants(), _prices(), [], 10.0)

    ec._cache.client = mock_redis
    tc._cache.clear()
    try:
        ec.put(1, key, cached_tl)
        mock_redis.get.return_value = mock_redis.setex.call_args.args[2]
        result = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
        assert result == cached_tl
        mock_redis.get.assert_called_once_with(ec._key(1, key))
    finally:
        ec._cache.client = None
        tc._cache.clear()


def test_redis_l2_write_on_compute():
    """After a full cache miss, the result is written to Redis."""
    from unittest.mock import MagicMock
    import app.event_cache as ec

    mock_redis = MagicMock()
    mock_redis.get.return_value = None

    ec._cache.client = mock_redis
    tc._cache.clear()
    try:
        result = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
        assert len(result) > 0
        mock_redis.setex.assert_called_once()
    finally:
        ec._cache.client = None
        tc._cache.clear()


def test_dropped_prewarm_cannot_serve_stale_timeline():
    """A stopped instance can lose queued work; the next read must recover."""
    from unittest.mock import MagicMock
    import app.event_cache as ec

    redis = MagicMock()
    redis.get.return_value = None
    ec._cache.client = redis
    tc._cache.clear()
    try:
        before = tc.get_timeline(1, _grants(), _prices(), [], 10.0)
        redis.setex.reset_mock()
        updated = _prices() + [{"date": datetime(2022, 1, 1), "price": 30.0}]
        # Simulate a mutation whose queued prewarm is lost at instance shutdown.
        after = tc.get_timeline(1, _grants(), updated, [], 10.0)
        assert len(after) > len(before)
        assert tc._cache[1][0] == tc._hash(_grants(), updated, [], 10.0)
        redis.setex.assert_called_once()
    finally:
        ec._cache.client = None
        tc._cache.clear()


def test_nested_source_cannot_mutate_cached_events(monkeypatch):
    from unittest.mock import MagicMock
    from app import event_cache

    redis = MagicMock()
    redis.get.return_value = None
    monkeypatch.setattr(event_cache._cache, "client", redis)
    monkeypatch.setattr(tc, "_cache", {})

    def read():
        return tc.get_timeline(1, _grants(), _prices(), [], 10.0)

    first = read()
    source = first[0]["source"].copy()
    first[0]["source"].clear()
    assert read()[0]["source"] == source
    redis.get.return_value = redis.setex.call_args.args[2]
    tc._cache.clear()
    from_redis = read()
    from_redis[0]["source"]["index"] = 999
    assert read()[0]["source"] == source
    from_local = read()
    from_local[0]["source"].clear()
    assert read()[0]["source"] == source
    assert redis.get.call_count == 2
    redis.setex.assert_called_once()


def test_invalid_cached_timelines_recompute_and_repair(monkeypatch):
    from unittest.mock import MagicMock
    from app import event_cache

    redis = MagicMock()
    redis.get.return_value = None
    monkeypatch.setattr(event_cache._cache, "client", redis)
    monkeypatch.setattr(tc, "_cache", {})

    def cold_read():
        tc._cache.clear()
        return tc.get_timeline(1, _grants(), _prices(), [], 10.0)

    expected = cold_read()
    key, ttl, payload = redis.setex.call_args.args
    assert expected[-1]["cum_shares"] == 100
    for invalid in [b"{}", b"[]", b"not json", b"[{}]", payload[:-1],
                    payload.replace(b"2020-06-01", b"2020-02-31"),
                    payload.replace(b'"cum_shares": 100', b'"cum_shares": 900')]:
        assert invalid != payload
        redis.reset_mock()
        redis.get.return_value = invalid
        assert cold_read() == expected
        redis.setex.assert_called_once_with(key, ttl, payload)
        redis.get.return_value = payload
        assert cold_read() == expected
        redis.setex.assert_called_once()
