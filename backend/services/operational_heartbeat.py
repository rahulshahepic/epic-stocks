"""Publish a private, signed success timestamp to the external monitor."""

import hashlib
import hmac
import http.client
import logging
import re
from datetime import datetime, timezone

logger = logging.getLogger(__name__)
HOSTS = {
    "staging": "staging-status-signals.epic-stocks.com",
    "production": "status-signals.epic-stocks.com",
}
KEY_NAMES = {
    "scheduler": "HEARTBEAT_SCHEDULER_KEY",
    "backup": "HEARTBEAT_BACKUP_KEY",
}


def publish_success(env, signal, completed=None):
    key = env.get(KEY_NAMES[signal])
    if not key:
        return
    environment = env.get("APP_ENV")
    host = HOSTS.get(environment)
    if not host or not re.fullmatch(r"[0-9a-f]{64}", key):
        logger.warning("Invalid operational heartbeat configuration for %s", signal)
        return
    timestamp = str(int((completed or datetime.now(timezone.utc)).timestamp()))
    message = f"epic-stocks/v1/{environment}/{signal}/{timestamp}".encode()
    signature = hmac.new(bytes.fromhex(key), message, hashlib.sha256).hexdigest()
    connection = http.client.HTTPSConnection(host, timeout=3)
    try:
        connection.request("POST", f"/v1/heartbeat/{signal}", headers={
            "X-Epic-Heartbeat-Timestamp": timestamp,
            "X-Epic-Heartbeat-Signature": signature,
            "User-Agent": "EpicStocksHeartbeat/1.0",
        })
        if connection.getresponse().status != 204:
            logger.warning("Operational heartbeat rejected for %s", signal)
    except (OSError, http.client.HTTPException):
        logger.warning("Operational heartbeat delivery failed for %s", signal)
    finally:
        connection.close()
