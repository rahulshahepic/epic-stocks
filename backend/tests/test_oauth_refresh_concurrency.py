"""Two separately committed refresh requests must revoke the replayed family."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import os
import threading

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from starlette.requests import Request

from database import Base
from scaffold.crypto import initialize_master_key
from scaffold.models import User
from scaffold.oauth import router
from scaffold.oauth.models import OAuthClient, OAuthGrant, OAuthRetiredRefresh
from scaffold.oauth.tokens import refresh_verifier


@pytest.mark.skipif(not os.getenv("TEST_POSTGRES_URL"), reason="CI supplies TEST_POSTGRES_URL")
def test_two_simultaneous_refreshes_revoke_the_family(monkeypatch):
    engine = create_engine(os.environ["TEST_POSTGRES_URL"])
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    raw = "synthetic-predecessor"
    monkeypatch.delenv("DOMAIN", raising=False)
    monkeypatch.setattr(router, "_provider_still_allowed", lambda uri: True)
    try:
        with factory() as db:
            initialize_master_key(db)
            owner = User(email="refresh-race@example.invalid", provider_name="test", google_id="race")
            db.add(owner)
            db.flush()
            db.add(OAuthClient(client_id="race-client", client_name="Synthetic client",
                               redirect_uris='["https://chatgpt.com/connector_platform_oauth_redirect"]',
                               scope="equity:read"))
            db.add(OAuthGrant(user_id=owner.id, client_id="race-client",
                              scope="equity:read", refresh_token=refresh_verifier(raw),
                              refresh_expires_at=datetime.now(timezone.utc) + timedelta(days=1)))
            db.commit()

        # Both requests verify the same token before either starts the CAS.
        barrier = threading.Barrier(2)
        original = router._issue

        def gated_issue(*args, **kwargs):
            barrier.wait(timeout=10)
            return original(*args, **kwargs)

        monkeypatch.setattr(router, "_issue", gated_issue)

        def attempt(_):
            request = Request({"type": "http", "method": "POST", "scheme": "http",
                               "path": "/oauth/token", "root_path": "", "query_string": b"",
                               "headers": [], "server": ("testserver", 80)})
            with factory() as db:
                response = router._refresh(db, request, raw, "race-client", None)
                return response.status_code, json.loads(response.body)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(attempt, range(2)))
        assert sorted(status for status, _ in results) == [200, 400]
        error = next(body for status, body in results if status == 400)
        assert error["error"] == "invalid_grant" and "refresh_token" not in error
        with factory() as db:
            assert db.query(OAuthGrant).count() == 0
            assert db.query(OAuthRetiredRefresh).count() == 0
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()
