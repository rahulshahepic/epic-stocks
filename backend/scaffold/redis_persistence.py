"""Verify the storage policy for Redis holding decrypted financial timelines."""
import redis
from redis.exceptions import RedisError


def persistence_disabled(client) -> bool:
    # Redis >= 7 supports fetching both effective settings in one request.
    # Redis-py may return decoded strings or bytes depending on the connection.
    settings = client.execute_command("CONFIG GET", "save", "appendonly")
    return settings in (
        {"save": "", "appendonly": "no"},
        {b"save": b"", b"appendonly": b"no"},
    )


def require_nonpersistent_redis(url: str | None) -> None:
    if not url:
        return
    try:
        with redis.Redis.from_url(
            url, decode_responses=True, socket_connect_timeout=3, socket_timeout=3,
        ) as client:
            if persistence_disabled(client):
                return
    except (RedisError, ValueError):
        # An unavailable or unauditable cache cannot pass deployment. Provider
        # errors can contain connection details, so report a fixed error.
        pass
    raise RuntimeError("Railway Redis must verify RDB and AOF persistence are disabled")
