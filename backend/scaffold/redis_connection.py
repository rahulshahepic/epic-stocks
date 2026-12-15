"""Independent Redis pools with bounded retries after a failed initial connection."""
import logging
from threading import Lock, Thread
from time import monotonic

import redis

logger = logging.getLogger(__name__)


class RedisConnection:
    def __init__(self, *, decode_responses):
        self.decode_responses = decode_responses
        self.client = None
        self._lock = Lock()
        self._retry_at = 0
        self._probe = None

    def get(self, url):
        if self.client is not None or not url:
            return self.client
        with self._lock:
            if self.client is not None or self._probe is not None or monotonic() < self._retry_at:
                return self.client
            token = self._probe = object()
            retry = bool(self._retry_at)
        if not retry:
            # Preserve the initial shared counter decision when Redis is healthy.
            return self._connect(url, token)
        # Retries also originate in async middleware. Never wait for a reconnect there.
        try:
            Thread(target=self._connect, args=(url, token), daemon=True, name="redis-reconnect").start()
        except RuntimeError:
            self._failed(token)
        return None

    def _failed(self, token):
        with self._lock:
            if self._probe is token:
                self._probe = None
                self._retry_at = monotonic() + 30
                logger.warning("Redis connection failed. Retrying on demand after 30 seconds.")

    def _connect(self, url, token):
        candidate = None
        try:
            candidate = redis.Redis.from_url(
                url, decode_responses=self.decode_responses,
                socket_connect_timeout=3, socket_timeout=3,
            )
            candidate.ping()
        except Exception:
            self._failed(token)
            if candidate is not None:
                self._close(candidate)
            return None
        with self._lock:
            if self._probe is token:
                self.client = candidate
                self._probe = None
                return candidate
        # A shutdown invalidated this probe while it was in flight.
        self._close(candidate)
        return None

    @staticmethod
    def _close(client):
        try:
            client.close()
        except Exception:
            logger.warning("Could not close Redis connection")

    def close(self):
        with self._lock:
            self._probe = None
            client, self.client = self.client, None
            self._retry_at = 0
        if client is not None:
            self._close(client)
