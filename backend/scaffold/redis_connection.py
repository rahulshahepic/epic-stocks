"""Independent Redis pools with bounded retries after a failed initial connection."""
import logging
from threading import Lock
from time import monotonic

import redis

logger = logging.getLogger(__name__)


class RedisConnection:
    def __init__(self, *, decode_responses):
        self.decode_responses = decode_responses
        self.client = None
        self._lock = Lock()
        self._retry_at = 0

    def get(self, url):
        if self.client is not None or not url:
            return self.client
        # Other requests keep using their fallback while one caller probes Redis.
        if not self._lock.acquire(blocking=False):
            return None
        try:
            if self.client is not None or monotonic() < self._retry_at:
                return self.client
            candidate = None
            try:
                candidate = redis.Redis.from_url(
                    url, decode_responses=self.decode_responses,
                    socket_connect_timeout=3, socket_timeout=3,
                )
                candidate.ping()
            except Exception:
                self._retry_at = monotonic() + 30
                logger.warning("Redis connection failed. Retrying on demand after 30 seconds.")
                if candidate is not None:
                    self._close(candidate)
                return None
            self.client = candidate
            return candidate
        finally:
            self._lock.release()

    @staticmethod
    def _close(client):
        try:
            client.close()
        except Exception:
            logger.warning("Could not close Redis connection")

    def close(self):
        with self._lock:
            if self.client is not None:
                self._close(self.client)
                self.client = None
            self._retry_at = 0
