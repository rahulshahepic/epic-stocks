from datetime import datetime, timezone
import hashlib
import hmac
from unittest.mock import Mock

import scheduled_jobs
from services import operational_heartbeat, railway_metrics


def test_publisher_sends_only_signed_timestamp_to_enrolled_host(monkeypatch, caplog):
    connection = Mock()
    connect = Mock(return_value=connection)
    monkeypatch.setattr(operational_heartbeat.http.client, "HTTPSConnection", connect)
    sleep = Mock()
    monkeypatch.setattr(operational_heartbeat.time, "sleep", sleep)
    connection.getresponse.return_value.status = 204
    key = "ab" * 32
    now = datetime(2027, 1, 2, 2, 20, tzinfo=timezone.utc)
    timestamp = str(int(now.timestamp()))
    env = {"APP_ENV": "staging", "HEARTBEAT_SCHEDULER_KEY": key, "DATABASE_URL": "fictional-private"}
    operational_heartbeat.publish_success(env, "scheduler", now)
    connect.assert_called_once_with("staging-status-signals.epic-stocks.com", timeout=3)
    message = f"epic-stocks/v1/staging/scheduler/{timestamp}".encode()
    connection.request.assert_called_once_with("POST", "/v1/heartbeat/scheduler", headers={
        "X-Epic-Heartbeat-Timestamp": timestamp,
        "X-Epic-Heartbeat-Signature": hmac.new(bytes.fromhex(key), message, hashlib.sha256).hexdigest(),
        "User-Agent": "EpicStocksHeartbeat/1.0",
    })
    connection.request.side_effect = TimeoutError("fictional-private")
    operational_heartbeat.publish_success(env, "scheduler", now)
    assert "Operational heartbeat delivery failed for scheduler" in caplog.text
    assert key not in caplog.text and "fictional-private" not in caplog.text
    assert connection.close.call_count == 4
    operational_heartbeat.publish_success({"APP_ENV": "staging"}, "scheduler", now)
    assert connect.call_count == 4
    assert [call.args[0] for call in sleep.call_args_list] == [0.25, 1]
    assert all(call == connection.request.call_args for call in connection.request.call_args_list)


def test_publisher_retries_transient_errors_but_finishes_on_rejection(monkeypatch):
    connection = Mock()
    connection.getresponse.side_effect = [Mock(status=503), Mock(status=429), Mock(status=204), Mock(status=401)]
    monkeypatch.setattr(operational_heartbeat.http.client, "HTTPSConnection", Mock(return_value=connection))
    sleep = Mock()
    monkeypatch.setattr(operational_heartbeat.time, "sleep", sleep)
    env = {"APP_ENV": "production", "HEARTBEAT_BACKUP_KEY": "cd" * 32}

    operational_heartbeat.publish_success(env, "backup")
    assert connection.request.call_count == 3
    operational_heartbeat.publish_success(env, "backup")
    assert connection.request.call_count == 4
    assert sleep.call_count == 2


def test_scheduler_reports_only_enrolled_successful_runner(monkeypatch):
    send = Mock()
    due = Mock(return_value={"maintenance": "not_due", "notifications": "already_done_or_running"})
    enrolled = Mock(return_value=False)
    monkeypatch.setattr(scheduled_jobs, "run_due", due)
    monkeypatch.setattr(railway_metrics, "is_worker", enrolled)
    monkeypatch.setattr(operational_heartbeat, "publish_success", send)

    assert scheduled_jobs.main() == 0
    send.assert_not_called()
    enrolled.return_value = True
    due.return_value = {"maintenance": "failed"}
    assert scheduled_jobs.main() == 1
    send.assert_not_called()
    due.return_value = {"maintenance": "completed"}
    assert scheduled_jobs.main() == 0
    send.assert_called_once_with(scheduled_jobs.os.environ, "scheduler")
