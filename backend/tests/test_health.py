from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from sqlalchemy.exc import SQLAlchemyError


@pytest.mark.parametrize("maintenance", [False, True])
def test_anonymous_health_supports_get_and_head(client, monkeypatch, maintenance):
    monkeypatch.setattr("scaffold.maintenance.is_maintenance_active", lambda: maintenance)
    headers = {"User-Agent": "Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)"}

    get = client.get("/api/health", headers=headers)
    head = client.head("/api/health", headers=headers)

    assert get.status_code == head.status_code == 200
    assert get.json() == {"status": "ok"}
    assert head.content == b""
    assert head.headers["content-type"] == get.headers["content-type"]
    assert head.headers["content-length"] == get.headers["content-length"]


def test_health_rejects_writes(client):
    assert client.post("/api/health").status_code == 405

@pytest.mark.parametrize("scenario", ["ready", "wrong-commit", "sqlite", "database-down", "production"])
def test_railway_health_reports_exact_commit_and_database_readiness(client, monkeypatch, scenario):
    commit = "a" * 40
    monkeypatch.setenv("APP_ENV", "production" if scenario == "production" else "staging")
    monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", "b" * 40 if scenario == "wrong-commit" else commit)
    connect = MagicMock()
    connection = connect.return_value.__enter__.return_value
    connection.execute.return_value.scalar_one.return_value = 1
    if scenario == "database-down":
        connect.side_effect = SQLAlchemyError("synthetic database failure")
    engine = SimpleNamespace(
        dialect=SimpleNamespace(name="sqlite" if scenario == "sqlite" else "postgresql"),
        connect=connect,
    )
    monkeypatch.setattr("main.database.engine", engine)

    response = client.get("/api/health", params={"railway_commit": commit})

    assert response.headers["cache-control"] == "no-store"
    if scenario == "ready":
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "commit": commit}
        assert str(connection.execute.call_args.args[0]) == "SELECT 1"
    else:
        assert response.status_code == 503
        assert response.json() == {"status": "unready"}
    if scenario in ("ready", "database-down"):
        connect.assert_called_once_with()
    else:
        connect.assert_not_called()
