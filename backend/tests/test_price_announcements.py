from datetime import date

import pytest

from tests.conftest import register_user, user_key
from tests.test_mcp_tools import Mcp, GRANT


def test_tentative_backdated_price_then_announcement(client):
    register_user(client)
    client.post("/api/grants", json=GRANT)
    year = date.today().year - 1
    applicable = f"{year}-01-01"
    response = client.post("/api/prices", json={"effective_date": applicable,
        "price": 110, "is_estimate": True})
    assert response.status_code == 201
    estimate = response.json()
    assert estimate["expected_announcement_date"] == f"{year}-03-01"
    assert estimate["is_estimate"] is True
    mcp = Mcp(client)
    assert mcp.call("get_dashboard")["price_is_estimate"] is True
    response = client.put(f'/api/prices/{estimate["id"]}', json={
        "price": 112, "announced_date": f"{year}-02-27", "version": estimate["version"]})
    assert response.status_code == 200
    assert response.json()["is_estimate"] is False
    rows = client.get("/api/prices").json()
    assert len(rows) == 1 and rows[0]["effective_date"] == applicable
    assert mcp.call("get_dashboard")["price_is_estimate"] is False


def test_date_edit_does_not_confirm_estimate(client):
    register_user(client)
    response = client.post("/api/prices", json={"effective_date": "2090-01-01", "price": 100})
    row = response.json()
    response = client.put(f'/api/prices/{row["id"]}', json={
        "effective_date": "2020-01-01", "version": row["version"]})
    assert response.status_code == 200
    assert response.json()["is_estimate"] is True


def test_list_prices_matches_applicable_tentative_dashboard_price(client):
    register_user(client)
    client.post("/api/grants", json=GRANT)
    last_year = date.today().year - 1
    this_year = date.today().year
    client.post("/api/prices", json={"effective_date": f"{last_year}-01-01", "price": 100})
    client.post("/api/prices", json={"effective_date": f"{this_year}-01-01", "price": 110,
        "is_estimate": True})
    mcp = Mcp(client)
    listed = mcp.call("list_prices")
    dashboard = mcp.call("get_dashboard")
    assert listed["current_price"] == dashboard["current_price"] == 110
    assert listed["price_is_estimate"] is dashboard["price_is_estimate"] is True
    assert listed["last_confirmed_price"] == 100
    assert listed["expected_announcement_date"] == f"{this_year}-03-01"
    assert [p["price"] for p in listed["prices"]] == [100]


def test_announcement_validation(client):
    register_user(client)
    for extra in ({"announced_date": "2090-03-01"},
                  {"is_estimate": True, "announced_date": "2020-03-01"}):
        response = client.post("/api/prices", json={"effective_date": "2020-01-01",
                                                   "price": 100, **extra})
        assert response.status_code == 422


def test_announcement_remains_tentative_as_of_january():
    from services.price_state import price_values, price_metadata
    from scaffold.models import Price
    values = price_values({"effective_date": "2027-01-01", "is_estimate": True}, today=date(2027, 1, 15))
    assert values["is_estimate"]
    price = Price(price=110, **values)
    assert price_metadata(price, date(2027, 3, 2))["price_is_estimate"]
    price.is_estimate = False
    price.announced_date = date(2027, 2, 27)
    assert price_metadata(price, date(2027, 1, 15))["price_is_estimate"]
    assert not price_metadata(price, date(2027, 2, 27))["price_is_estimate"]


def test_no_notification_on_applicable_date_reminder_after_expected_announcement(client, db_session):
    from scaffold.notifications import get_todays_events_for_user, build_notification_payload
    from scaffold.email_sender import build_event_email
    from scaffold.models import User
    register_user(client)
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110, "is_estimate": True})
    user = db_session.query(User).first()
    with user_key(user):
        assert get_todays_events_for_user(user, db_session, date(2020, 1, 1)) == []
        assert get_todays_events_for_user(user, db_session, date(2020, 2, 29)) == []
        events = get_todays_events_for_user(user, db_session, date(2020, 3, 1))
    assert [e["event_type"] for e in events] == ["Share Price Update"]
    payload = build_notification_payload(events, date(2020, 3, 1))
    assert payload["title"] == "Update your share price"
    assert "effective 2020-01-01" in payload["body"] and "2020-03-01" in payload["body"]
    assert payload["data"]["url"] == "/prices#announced-price"
    from unittest.mock import patch
    with patch("scaffold.email_sender.app_url", return_value="https://example.test"):
        subject, text, html, _ = build_event_email(events)
    assert subject == "Epic Stocks: update your share price"
    assert "add or update your price" in text
    assert "Log in at https://example.test/prices" in text
    assert 'href="https://example.test/prices"' in html


def test_confirmed_price_sends_no_reminder(client, db_session):
    from scaffold.notifications import get_todays_events_for_user
    from scaffold.models import User
    register_user(client)
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110,
                                     "announced_date": "2020-02-27"})
    user = db_session.query(User).first()
    with user_key(user):
        assert get_todays_events_for_user(user, db_session, date(2020, 3, 2)) == []


def test_overdue_estimates_collapse_into_one_reminder_for_the_latest(client, db_session):
    from scaffold.notifications import get_todays_events_for_user
    from scaffold.models import User
    register_user(client)
    for year in (2019, 2020):
        client.post("/api/prices", json={"effective_date": f"{year}-01-01", "price": 100 + year % 10,
                                         "is_estimate": True})
    user = db_session.query(User).first()
    with user_key(user):
        events = get_todays_events_for_user(user, db_session, date(2020, 3, 5))
    assert len(events) == 1
    assert events[0]["price_effective_date"] == "2020-01-01"
    assert len(events[0]["_reminder_price_ids"]) == 2


def test_moving_expected_date_rearms_reminder(client, db_session):
    from datetime import datetime, timezone
    from scaffold.notifications import get_todays_events_for_user
    from scaffold.models import User, Price
    register_user(client)
    row = client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110,
                                           "is_estimate": True}).json()
    user = db_session.query(User).first()
    with user_key(user):
        db_session.query(Price).update({Price.announcement_notified_at: datetime.now(timezone.utc)})
        db_session.commit()
        assert get_todays_events_for_user(user, db_session, date(2020, 3, 5)) == []
    version = client.get("/api/prices").json()[0]["version"]
    assert client.put(f'/api/prices/{row["id"]}', json={"expected_announcement_date": "2020-03-10",
                                                        "version": version}).status_code == 200
    with user_key(user):
        assert get_todays_events_for_user(user, db_session, date(2020, 3, 9)) == []
        assert len(get_todays_events_for_user(user, db_session, date(2020, 3, 10))) == 1


def test_tentative_notification_qualifies_values():
    from scaffold.notifications import build_notification_payload
    from scaffold.email_sender import build_event_email
    events = [{"event_type": "Vesting", "price_is_estimate": True,
               "expected_announcement_date": "2027-03-01"}]
    assert "tentative" in build_notification_payload(events)["body"]
    assert "2027-03-01" in build_event_email(events)[2]


def test_plugin_can_save_and_confirm_backdated_estimate(client):
    register_user(client)
    mcp = Mcp(client)
    saved = mcp.save("price", {"effective_date": "2020-01-01",
        "price": 110, "is_estimate": True, "expected_announcement_date": "2020-03-01"})
    assert mcp.call("list_prices", include_projections=True)["projected_prices"][0]["is_estimate"]
    mcp.save("price", id=saved["id"], values={
        "price": 112, "announced_date": "2020-02-27", "version": saved["version"]})
    prices = mcp.call("list_prices")["prices"]
    assert len(prices) == 1 and prices[0]["announced_date"] == "2020-02-27"


def test_workbook_roundtrip_preserves_tentative_status(client):
    import io
    register_user(client)
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110,
        "is_estimate": True, "expected_announcement_date": "2020-03-05"})
    export = client.get("/api/export/excel")
    assert export.status_code == 200
    from app.routers.epic_import import _payload_from_xlsx
    workbook_payload = _payload_from_xlsx(export.content)
    assert workbook_payload["prices"][0]["expected_announcement_date"] == "2020-03-05"
    imported = client.post("/api/import/excel", files={"file":
        ("prices.xlsx", io.BytesIO(export.content), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    assert imported.status_code == 201, imported.text
    prices = client.get("/api/prices").json()
    assert len(prices) == 1
    assert prices[0]["is_estimate"] is True
    assert prices[0]["expected_announcement_date"] == "2020-03-05"
    assert prices[0]["announced_date"] is None


def test_an_import_confirms_an_estimate_at_the_same_price(client):
    register_user(client)
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110,
        "is_estimate": True})
    draft = {"grants": [], "prices": [{"effective_date": "2020-01-01", "price": 110,
        "is_estimate": False, "announced_date": "2020-02-27"}]}
    response = client.post("/api/epic-import/changes", json={"draft": draft})
    assert response.status_code == 200, response.text
    changes = response.json()["changes"]
    assert [(c["kind"], c["action"]) for c in changes] == [("price", "update")]
    token = client.post("/api/changes/preview", json={"changes": changes}).json()["confirm"]
    assert client.post("/api/changes/apply", json={"changes": changes, "confirm": token}).status_code == 200
    prices = client.get("/api/prices").json()
    assert len(prices) == 1 and prices[0]["is_estimate"] is False


def test_growth_can_start_at_current_january_after_it_has_passed(client):
    register_user(client)
    year = date.today().year
    client.post("/api/prices", json={"effective_date": f"{year-1}-01-01", "price": 100})
    response = client.post("/api/flows/growth-price", json={"annual_growth_pct": 10,
        "first_date": f"{year}-01-01", "through_date": f"{year+1}-01-01"})
    assert response.status_code == 201, response.text
    assert [p["price"] for p in response.json()] == [110, 121]
    assert all(p["is_estimate"] for p in response.json())
    assert response.json()[0]["expected_announcement_date"] == f"{year}-03-01"


def test_migration_keeps_legacy_status_and_does_not_invent_actual_dates():
    import importlib.util
    from pathlib import Path
    from sqlalchemy import create_engine, text
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    path = Path(__file__).parents[1] / "alembic/versions/j1k2l3m4n5o6_price_announcement_dates.py"
    spec = importlib.util.spec_from_file_location("price_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE prices (id INTEGER PRIMARY KEY, effective_date DATE, is_estimate BOOLEAN)"))
        connection.execute(text("INSERT INTO prices VALUES (1, '2027-01-01', 1), (2, '2026-01-01', 0)"))
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        rows = connection.execute(text("SELECT is_estimate, expected_announcement_date, announced_date FROM prices ORDER BY id")).all()
        assert rows == [(1, "2027-03-01", None), (0, None, None)]


@pytest.mark.parametrize("bad", [12, [], {}, True, "not-a-date"])
def test_draft_rejects_invalid_announcement_without_exception(bad, db_session):
    from app.epic_import import draft_from_payload
    from app.epic_import.skeleton import Skeleton
    draft, findings = draft_from_payload({"grants": [], "prices": [{"effective_date": "2020-01-01",
        "price": 110, "is_estimate": True, "expected_announcement_date": bad}]}, Skeleton())
    assert not draft.prices
    assert any(f.code == "R1" for f in findings)


@pytest.mark.parametrize("email_success", [True, False])
def test_reminder_is_pending_until_daily_notification_delivers_it(client, db_session, email_success):
    from scaffold.models import User, Price
    from scaffold.notifications import get_todays_events_for_user, send_daily_notifications
    from tests.conftest import user_key
    from unittest.mock import patch
    register_user(client)
    client.put("/api/notifications/email?enabled=true", json={})
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110,
                                   "is_estimate": True})
    user = db_session.query(User).first()
    with user_key(user):
        events = get_todays_events_for_user(user, db_session, date(2020, 3, 2))
        assert len(events) == 1 and events[0]["expected_announcement_date"] == "2020-03-01"
    # A failed delivery leaves the reminder pending for the next run.
    with (patch("scaffold.notifications.SessionLocal", return_value=db_session),
          patch("scaffold.email_sender.email_configured", return_value=True),
          patch("scaffold.email_sender.send_email", return_value=email_success) as send):
        send_daily_notifications(date(2020, 3, 2))
        assert send.call_count == 1
    user = db_session.query(User).first()
    with user_key(user):
        assert (db_session.query(Price).first().announcement_notified_at is not None) == email_success
        assert bool(get_todays_events_for_user(user, db_session, date(2020, 3, 3))) == (not email_success)


def test_shared_viewer_gets_no_reminder_and_owners_stays_pending(client, make_client, db_session):
    from datetime import datetime, timezone
    from unittest.mock import patch
    from scaffold.models import User, Price, EmailPreference, Invitation
    from scaffold.notifications import send_daily_notifications

    register_user(client, "owner@test.com")
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 110,
                                     "is_estimate": True})
    with make_client("viewer@test.com"):
        owner = db_session.query(User).filter(User.email == "owner@test.com").one()
        viewer = db_session.query(User).filter(User.email == "viewer@test.com").one()
        db_session.query(EmailPreference).filter(EmailPreference.user_id == owner.id).update({"enabled": 0})
        db_session.add(Invitation(inviter_id=owner.id, invitee_id=viewer.id,
                                  invitee_email=viewer.email, status="accepted", notify_enabled=1,
                                  token="owner-viewer-token", short_code="owner-viewer-code",
                                  expires_at=datetime(2030, 1, 1, tzinfo=timezone.utc)))
        db_session.commit()
        with (patch("scaffold.notifications.SessionLocal", return_value=db_session),
              patch("scaffold.email_sender.email_configured", return_value=True),
              patch("scaffold.email_sender.send_email", return_value=True) as send):
            send_daily_notifications(date(2020, 3, 2))
            assert send.call_count == 0
        with user_key(db_session.query(User).filter(User.email == "owner@test.com").one()):
            assert db_session.query(Price).one().announcement_notified_at is None


@pytest.mark.parametrize("delivered", [False, True])
def test_missing_current_price_reminder_records_only_successful_delivery(client, db_session, delivered):
    from unittest.mock import patch
    from scaffold.models import User
    from scaffold.notifications import get_todays_events_for_user, send_daily_notifications

    register_user(client)
    assert client.post("/api/grants", json=GRANT).status_code == 201
    client.put("/api/notifications/email?enabled=true", json={})
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 100})
    user = db_session.query(User).one()
    with user_key(user):
        assert not get_todays_events_for_user(user, db_session, date(2021, 2, 28))
        events = get_todays_events_for_user(user, db_session, date(2021, 3, 2))
        assert len(events) == 1 and events[0]["_price_reminder_year"] == 2021
    with (patch("scaffold.notifications.SessionLocal", return_value=db_session),
          patch("scaffold.email_sender.email_configured", return_value=True),
          patch("scaffold.email_sender.send_email", return_value=delivered) as send):
        send_daily_notifications(date(2021, 3, 2))
        assert send.call_count == 1
    user = db_session.query(User).one()
    assert user.price_reminder_year == (2021 if delivered else None)
    with user_key(user):
        assert bool(get_todays_events_for_user(user, db_session, date(2021, 3, 3))) is (not delivered)
        assert get_todays_events_for_user(user, db_session, date(2022, 3, 2))[0]["_price_reminder_year"] == 2022


def test_current_confirmed_price_suppresses_annual_missing_price_reminder(client, db_session):
    from scaffold.models import User
    from scaffold.notifications import get_todays_events_for_user

    register_user(client)
    client.post("/api/grants", json=GRANT)
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 100,
                                   "announced_date": "2020-02-27"})
    user = db_session.query(User).one()
    with user_key(user):
        assert not get_todays_events_for_user(user, db_session, date(2020, 3, 2))


def test_move_confirmed_price_over_estimate(client):
    register_user(client)
    url = "/api/prices"
    source = client.post(url, json={"effective_date": "2024-01-02", "price": 100}).json()
    target = {"effective_date": "2024-01-01", "price": 90, "is_estimate": True}
    assert client.post(url, json=target).status_code == 201
    edit = {"effective_date": target["effective_date"], "version": source["version"]}
    response = client.put(f"{url}/{source['id']}", json=edit)
    assert response.status_code == 200
    assert client.get(url).json() == [dict(source, effective_date="2024-01-01", version=source["version"] + 1)]


@pytest.mark.parametrize("source_estimate,target_estimate", [(True, True), (False, False), (True, False)])
def test_price_collision_rejected_then_retry(client, source_estimate, target_estimate):
    register_user(client)
    url = "/api/prices"
    source = client.post(url, json={"effective_date": "2024-01-02", "price": 100,
                                    "is_estimate": source_estimate}).json()
    target = {"effective_date": "2024-01-01", "price": 90, "is_estimate": target_estimate}
    assert client.post(url, json=target).status_code == 201
    before = client.get(url).json()
    assert client.post(url, json=target).status_code == 409
    path = f"{url}/{source['id']}"
    edit = {"effective_date": target["effective_date"], "price": 101, "version": source["version"]}
    assert client.put(path, json=edit).status_code == 409
    assert client.put(path, json=dict(edit, announced_date="2099-01-01")).status_code == 422
    assert client.get(url).json() == before
    retry = client.put(path, json=dict(edit, effective_date="2023-12-31"))
    assert retry.status_code == 200
    assert retry.json()["is_estimate"] is source_estimate
    stale = client.put(path, json=edit)
    assert stale.status_code == 409
    assert stale.json()["current_version"] == retry.json()["version"]
    assert client.get(url).json() == [retry.json(), before[0]]


def test_price_move_mcp_preview_and_confirmation(client):
    register_user(client)
    url = "/api/prices"
    for day in (1, 2):
        assert client.post(url, json={"effective_date": f"2024-01-0{day}", "price": day * 100,
                                      "is_estimate": True}).status_code == 201
    original = client.get(url).json()
    target, source = original
    changes = [{"kind": "price", "action": "update", "id": source["id"], "version": source["version"],
                "values": {"effective_date": target["effective_date"], "announced_date": "2024-03-01"}}]
    mcp = Mcp(client)
    preview = mcp.call("apply_changes", changes=changes)
    assert preview["applied"] is False
    assert client.get(url).json() == original
    updated = client.put(f"{url}/{target['id']}", json={"price": 150, "version": target["version"]})
    assert updated.status_code == 200
    assert "preview" in mcp.error("apply_changes", changes=changes, confirm=preview["confirm"])
    assert client.get(url).json() == [updated.json(), source]
    retry = mcp.call("apply_changes", changes=changes)
    assert mcp.call("apply_changes", changes=changes, confirm=retry["confirm"])["applied"]
    saved, = client.get(url).json()
    assert saved["id"] == source["id"]
    assert saved["effective_date"] == target["effective_date"]
    assert saved["announced_date"] == "2024-03-01"
    assert not saved["is_estimate"]
    assert mcp.call("list_prices")["current_price"] == saved["price"] == 200


def test_price_move_over_new_placeholder_in_one_batch(client):
    register_user(client)
    assert client.post("/api/grants", json=GRANT).status_code == 201
    url = "/api/prices"
    for day, amount in [("2024-01-01", 50), ("2026-01-01", 100), ("2090-01-01", 150)]:
        assert client.post(url, json={"effective_date": day, "price": amount}).status_code == 201
    before = client.get(url).json()
    prior, source, future = before
    date_to_fix = "2025-12-31"
    changes = [
        {"kind": "price", "action": "create",
         "values": {"effective_date": date_to_fix, "price": 90, "is_estimate": True}},
        {"kind": "price", "action": "update", "id": source["id"], "version": source["version"],
         "values": {"effective_date": date_to_fix}},
    ]
    mcp = Mcp(client)
    preview = mcp.call("apply_changes", changes=changes)
    assert not preview["applied"]
    assert client.get(url).json() == before
    assert mcp.call("apply_changes", changes=changes, confirm=preview["confirm"])["applied"]
    corrected = dict(source, effective_date=date_to_fix, version=source["version"] + 1)
    assert client.get(url).json() == [prior, corrected, future]
    for cutoff, amount in [("2025-12-30", 50), (date_to_fix, 100), ("2090-01-02", 150)]:
        dashboard = client.get("/api/dashboard", params={"as_of": cutoff}).json()
        assert dashboard["current_price"] == amount
        assert dashboard["price_is_estimate"] is (amount == 150)
        assert client.get("/api/preview-exit", params={"date": cutoff}).json()["share_price"] == amount
    events = client.get("/api/events").json()
    assert any(e["date"] == date_to_fix and e["share_price"] == 100 for e in events)


@pytest.mark.parametrize("move", [False, True], ids=["create", "move"])
def test_price_commit_conflict_restores_flushed_placeholder_and_allows_retry(client, db_session, monkeypatch, move):
    from sqlalchemy.exc import IntegrityError
    from scaffold.models import Price

    register_user(client)
    target = "2024-01-01"
    placeholder = client.post("/api/prices", json={
        "effective_date": target, "price": 15, "is_estimate": True,
    }).json()
    payload = {"effective_date": target, "price": 20, "is_estimate": False}
    if move:
        source = client.post("/api/prices", json={"effective_date": "2023-01-01", "price": 10}).json()
        payload["version"] = source["version"]
        url = f"/api/prices/{source['id']}"
    before = client.get("/api/prices").json()

    def replace():
        return client.put(url, json=payload) if move else client.post("/api/prices", json=payload)

    def conflict():
        # The router has already flushed the delete. Fail the replacement at commit.
        with db_session.no_autoflush:
            assert db_session.query(Price).filter_by(id=placeholder["id"]).count() == 0
        raise IntegrityError("price write", {}, ValueError("simulated date collision"))

    with monkeypatch.context() as patch:
        patch.setattr(db_session, "commit", conflict)
        response = replace()
    assert response.status_code == 409
    assert response.json()["detail"] == "A price already exists for that date"
    assert client.get("/api/prices").json() == before
    assert replace().status_code == (200 if move else 201)
    saved, = client.get("/api/prices").json()
    assert (saved["effective_date"], saved["price"], saved["is_estimate"]) == (target, 20, False)
    assert client.get(f"/api/prices/{saved['id']}").json() == saved


def test_price_quota_allows_replacement_and_retry_after_delete(client, monkeypatch):
    from scaffold.quota import ROW_QUOTAS

    register_user(client)
    monkeypatch.setitem(ROW_QUOTAS, "Price", 1)
    url = "/api/prices"
    estimate = {"effective_date": "2024-01-01", "price": 10, "is_estimate": True}
    original = client.post(url, json=estimate)
    assert original.status_code == 201
    next_price = {"effective_date": "2025-01-01", "price": 30}
    rejected = client.post(url, json=next_price)
    assert rejected.status_code == 409
    assert "Limit reached" in rejected.json()["detail"]
    assert client.get(url).json() == [original.json()]

    confirmed = client.post(url, json=dict(estimate, price=20, is_estimate=False))
    assert confirmed.status_code == 201
    row = confirmed.json()
    assert row["price"] == 20 and row["is_estimate"] is False
    assert client.get(url).json() == [row]
    path = f"{url}/{row['id']}"
    assert client.delete(path).status_code == 204
    assert client.get(path).status_code == 404
    assert client.delete(path).status_code == 404
    assert client.get(url).json() == []
    retry = client.post(url, json=next_price)
    assert retry.status_code == 201
    saved, = client.get(url).json()
    assert saved == retry.json()
    assert saved["price"] == 30 and saved["effective_date"] == "2025-01-01"


def test_same_date_replacement_cannot_displace_another_accounts_estimate(client, make_client):
    register_user(client)
    url = "/api/prices"
    estimate = {"effective_date": "2024-01-01", "price": 10, "is_estimate": True}
    owner = client.post(url, json=estimate).json()
    path = f"{url}/{owner['id']}"
    with make_client("other@example.com") as other:
        assert other.get(url).json() == []
        assert other.get(path).status_code == 404
        assert other.put(path, json={"version": owner["version"], "price": 15}).status_code == 404
        assert other.delete(path).status_code == 404
        assert other.post(url, json=estimate).status_code == 201
        confirmed = other.post(url, json=dict(estimate, price=20, is_estimate=False))
        assert confirmed.status_code == 201
        assert other.get(url).json() == [confirmed.json()]
        assert confirmed.json()["id"] != owner["id"]
    assert client.get(path).json() == owner
    assert client.get(url).json() == [owner]


def test_reopening_confirmed_price_rearms_same_date_reminder_only_on_transition(client, db_session):
    from datetime import datetime, timezone
    from scaffold.models import Price, User
    from scaffold.notifications import get_todays_events_for_user

    register_user(client)
    row = client.post("/api/prices", json={
        "effective_date": "2020-01-01", "price": 10, "is_estimate": True,
    }).json()
    path = f"/api/prices/{row['id']}"
    user = db_session.query(User).one()
    with user_key(user):
        db_session.query(Price).update({Price.announcement_notified_at: datetime.now(timezone.utc)})
        db_session.commit()

    def edit(**changes):
        current = client.get(path).json()
        response = client.put(path, json=dict(changes, version=current["version"]))
        assert response.status_code == 200
        return response.json()

    assert edit(price=12)["is_estimate"] is True
    with user_key(user):
        assert get_todays_events_for_user(user, db_session, date(2020, 3, 5)) == []
    confirmed = edit(announced_date="2020-03-03")
    assert confirmed["is_estimate"] is False
    invalid = client.put(path, json={"version": confirmed["version"], "is_estimate": True,
                                     "announced_date": "2020-03-03"})
    assert invalid.status_code == 422
    assert client.get(path).json() == confirmed
    with user_key(user):
        assert db_session.query(Price).one().announcement_notified_at is not None
    reopened = edit(is_estimate=True)
    assert reopened["announced_date"] is None
    assert reopened["expected_announcement_date"] == confirmed["expected_announcement_date"] == "2020-03-01"
    with user_key(user):
        event, = get_todays_events_for_user(user, db_session, date(2020, 3, 5))
        assert event["event_type"] == "Share Price Update"
        assert event["price_effective_date"] == "2020-01-01"
