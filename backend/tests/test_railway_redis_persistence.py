from unittest.mock import MagicMock

import pytest
from redis.exceptions import ResponseError, WatchError

from app import event_cache
from scaffold.redis_persistence import require_nonpersistent_redis


@pytest.mark.parametrize("settings", [
    {"save": "60 1", "appendonly": "no"},
    {"save": "", "appendonly": "yes"},
    {"save": ""},
    ResponseError("permission denied"),
    WatchError("disconnected"),
])
def test_railway_never_queues_decrypted_timeline_without_persistence_check(monkeypatch, settings):
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_ID", "fictional-staging")
    client = MagicMock()
    transaction = client.pipeline.return_value.__enter__.return_value
    if isinstance(settings, Exception):
        transaction.execute_command.side_effect = settings
    else:
        transaction.execute_command.return_value = settings
    monkeypatch.setattr(event_cache._cache, "client", client)

    event_cache.put(1, "fictional-input", [{"event_type": "Vesting"}])

    transaction.watch.assert_called_once()
    transaction.setex.assert_not_called()
    transaction.execute.assert_not_called()
    client.setex.assert_not_called()


def test_railway_checks_and_writes_on_the_same_watched_connection(monkeypatch):
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_ID", "fictional-staging")
    client = MagicMock()
    transaction = client.pipeline.return_value.__enter__.return_value
    transaction.execute_command.return_value = {b"save": b"", b"appendonly": b"no"}
    monkeypatch.setattr(event_cache._cache, "client", client)

    event_cache.put(1, "fictional-input", [{"event_type": "Vesting"}])

    assert [entry[0] for entry in transaction.method_calls] == [
        "watch", "execute_command", "multi", "setex", "execute",
    ]
    client.setex.assert_not_called()


@pytest.mark.parametrize("settings, allowed", [
    ({"save": "", "appendonly": "no"}, True),
    ({"save": "60 1", "appendonly": "no"}, False),
    ({"save": "", "appendonly": "yes"}, False),
    ({"appendonly": "no"}, False),
    (ResponseError("private connection detail"), False),
])
def test_deploy_preflight_requires_effective_policy(monkeypatch, settings, allowed):
    from scaffold import redis_persistence

    connect = MagicMock()
    client = connect.return_value.__enter__.return_value
    if isinstance(settings, Exception):
        client.execute_command.side_effect = settings
    else:
        client.execute_command.return_value = settings
    monkeypatch.setattr(redis_persistence.redis.Redis, "from_url", connect)

    if allowed:
        require_nonpersistent_redis("redis://fictional-cache")
    else:
        with pytest.raises(RuntimeError, match="must verify RDB and AOF") as error:
            require_nonpersistent_redis("redis://fictional-cache")
        assert "private connection detail" not in str(error.value)
    client.execute_command.assert_called_once_with("CONFIG GET", "save", "appendonly")
