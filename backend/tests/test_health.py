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


@pytest.mark.parametrize(
    "scenario", ["ready", "database-down", "unenrolled", "missing-build", "explicit-match", "explicit-mismatch"]
)
def test_external_database_check_keeps_liveness_and_exact_build_verification(client, monkeypatch, scenario):
    monkeypatch.setenv("APP_ENV", "staging")
    if scenario == "missing-build":
        monkeypatch.delenv("RAILWAY_GIT_COMMIT_SHA", raising=False)
    else:
        monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", "a" * 40)
    monkeypatch.setattr("main.is_railway_web", lambda: scenario != "unenrolled")
    connect = MagicMock()
    connection = connect.return_value.__enter__.return_value
    connection.execute.return_value.scalar_one.return_value = 1
    if scenario == "database-down":
        connect.side_effect = SQLAlchemyError("synthetic database failure")
    monkeypatch.setattr(
        "main.database.engine", SimpleNamespace(dialect=SimpleNamespace(name="postgresql"), connect=connect)
    )

    params = {"check": "database"}
    if scenario in ("explicit-match", "explicit-mismatch"):
        params["railway_commit"] = ("a" if scenario == "explicit-match" else "b") * 40
    assert client.get("/api/health").json() == {"status": "ok"}
    connect.assert_not_called()

    response = client.get("/api/health", params=params)

    assert response.headers["cache-control"] == "no-store"
    if scenario == "explicit-match":
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "commit": "a" * 40}
        connect.assert_called_once_with()
    elif scenario == "ready":
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "check": "database"}
        assert str(connection.execute.call_args.args[0]) == "SELECT 1"
        monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", "c" * 40)
        after_deploy = client.get("/api/health", params=params)
        assert after_deploy.status_code == 200
        assert after_deploy.json() == {"status": "ok", "check": "database"}
        assert connect.call_count == 2
    else:
        assert response.status_code == 503
        expected = {"status": "unready"}
        if scenario != "explicit-mismatch":
            expected["check"] = "database"
        assert response.json() == expected
        if scenario == "database-down":
            connect.assert_called_once_with()
        else:
            connect.assert_not_called()



@pytest.mark.parametrize("query", ["check=databse", "check=", "check=databse&check=database"])
def test_health_rejects_invalid_check_without_probing_database(client, monkeypatch, query):
    from main import health

    readiness = MagicMock(wraps=health)
    monkeypatch.setattr("main.health", readiness)

    response = client.get(f"/api/health?{query}")

    assert response.status_code == 400
    assert response.headers["cache-control"] == "no-store"
    readiness.assert_not_called()
