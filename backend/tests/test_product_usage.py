from datetime import datetime, timezone
from types import SimpleNamespace

from sqlalchemy import select

from app import product_usage as usage
from scaffold.models import ProductUsageDay, SystemSettings, User
from scaffold.user_deletion import delete_user


def make_user(db, day, name, **fields):
    user = User(email=f'{name}@example.test', google_id=name, created_at=datetime(2026, 11, day), **fields)
    db.add(user)
    db.commit()
    return user


def clock(monkeypatch, day):
    monkeypatch.setattr(usage, 'now', lambda: datetime(2026, 11, day, 12, tzinfo=timezone.utc))


def test_account_days_and_mature_signup_windows(db_session, monkeypatch):
    db = db_session
    db.add(SystemSettings(key=usage.STARTED_KEY, value='2026-11-01T12:00:00+00:00'))
    repeat = make_user(db, 2, 'repeat')
    once = make_user(db, 2, 'once')
    make_user(db, 2, 'unused')
    old = make_user(db, 1, 'partial_coverage')
    recent = make_user(db, 19, 'recent')
    reviewer = make_user(db, 2, 'reviewer', is_synthetic=True)
    owner = make_user(db, 2, 'owner')
    monkeypatch.setattr(usage, 'get_admin_emails', lambda: {owner.email})
    clock(monkeypatch, 2)
    for user in (repeat, repeat, once, old, reviewer, owner):
        usage.record_job(db, user.id, usage.Job.position)
    usage.record_job(db, once.id, usage.Job.retirement)
    clock(monkeypatch, 4)
    usage.record_job(db, repeat.id, usage.Job.position)
    clock(monkeypatch, 19)
    usage.record_job(db, recent.id, usage.Job.position)
    clock(monkeypatch, 20)
    report = usage.report(db, 30)
    assert report['jobs']['position'] == {'accounts': 4, 'repeat_accounts': 1}
    first, latest = report['signup_weeks']
    assert first['signup_accounts'] == 3
    assert first['day_7'] == {'eligible': 3, 'no_result': 1, 'one_day': 1, 'returned': 1}
    assert first['day_30']['eligible'] == latest['day_7']['eligible'] == 0
    repeat_id = repeat.id
    delete_user(db, repeat_id)
    db.commit()
    assert db.scalar(select(ProductUsageDay.user_id).where(ProductUsageDay.user_id == repeat_id)) is None


def test_demo_and_preview_aggregate_and_honor_privacy(db_session, monkeypatch):
    db = db_session
    clock(monkeypatch, 5)
    for headers in ({}, {}, {'dnt': '1'}, {'sec-gpc': '1'}):
        usage.record_public(db, SimpleNamespace(headers=headers), usage.PublicEvent.demo_opened)
    usage.record_public(db, SimpleNamespace(headers={}), usage.PublicEvent.preview_load)
    counts = usage.report(db, 1)['public_requests']
    assert counts['demo_opened'] == 2
    assert counts['preview_load'] == 1
    assert counts['preview_start'] == 0


def test_admin_report_combines_sources_and_requires_admin(client, monkeypatch):
    import json
    from tests.conftest import register_user
    from tests.test_mcp_admin import _connect_admin, _rpc
    from tests.test_epic_import import upload_files

    monkeypatch.setenv('ADMIN_EMAIL', 'admin@example.com')
    assert client.post('/api/product-usage/public', json={'event': 'demo_opened'}).status_code == 204
    assert client.post('/api/product-usage/public', json={'event': 'preview_data_saved'}).status_code == 422
    assert client.post('/api/product-usage/account', json={'job': 'position'}).status_code == 401
    assert client.get('/api/admin/product-usage').status_code == 401

    register_user(client, 'member@example.test')
    assert client.get('/api/admin/product-usage').status_code == 403
    assert client.post('/api/product-usage/account', json={'job': 'position'}).status_code == 204
    assert client.post('/api/product-usage/account', json={'job': 'position'}).status_code == 204
    assert client.post('/api/product-usage/account', json={'job': 'loans'}, headers={'DNT': '1'}).status_code == 204
    assert client.post('/api/trial/analyze', files=upload_files(), data={'measure_usage': 'false'}).status_code == 200
    changes = [{'kind': 'price', 'action': 'create', 'values': {'effective_date': '2026-01-01', 'price': 100}}]
    confirm = client.post('/api/changes/preview', json={'changes': changes}).json()['confirm']
    assert client.post('/api/changes/apply', json={'changes': changes, 'confirm': 'wrong', 'from_trial': True}).status_code == 422
    assert client.post('/api/changes/apply', json={'changes': changes, 'confirm': confirm, 'from_trial': True}).status_code == 200

    register_user(client, 'admin@example.com')
    report = client.get('/api/admin/product-usage?days=1').json()
    assert report['jobs']['position']['accounts'] == 1
    assert report['jobs']['loans']['accounts'] == 0
    assert report['legacy_preview_request_totals']['previews'] == 0
    assert report['opt_in_trial_counts']['starts'] == 0
    assert report['public_requests']['demo_opened'] == 1
    assert report['public_requests']['preview_start'] == report['public_requests']['preview_computed'] == 1
    assert report['public_requests']['preview_data_saved'] == 1
    assert 'member@example.test' not in json.dumps(report)
    token = _connect_admin(client)['access_token']
    result = _rpc(client, token, 'tools/call', {'name': 'admin_product_usage', 'arguments': {'days': 1}})
    assert json.loads(result['content'][0]['text'])['jobs'] == report['jobs']


def test_assistant_generic_reads_and_preview_writes_are_not_core_results(db_session, monkeypatch):
    db = db_session
    clock(monkeypatch, 5)
    user = make_user(db, 3, 'assistant-user')
    request = SimpleNamespace(headers={})
    usage.observe_mcp(db, None, user.id, 'run_retirement_simulation', {})
    usage.observe_mcp(db, request, user.id, 'get_account_context', {'environment': 'production'})
    usage.observe_mcp(db, request, user.id, 'list_loans', {'loans': []})
    usage.observe_mcp(db, request, user.id, 'list_events', {'events': [{'event_type': 'Share Price'}]})
    usage.observe_mcp(db, request, user.id, 'apply_changes', {'applied': False})
    assert usage.report(db, 1)['jobs']['assistant']['accounts'] == 0
    usage.observe_mcp(db, request, user.id, 'run_retirement_simulation', {})
    usage.observe_mcp(db, request, user.id, 'run_retirement_simulation', {})
    usage.observe_mcp(db, request, user.id, 'get_dashboard', {'account_empty': False, 'vested_shares': 0})
    usage.observe_mcp(db, request, user.id, 'get_compensation', {'entries': [{'year': 2026}]})
    usage.observe_mcp(db, request, user.id, 'list_events', {'events': [{'event_type': 'Vesting'}]})
    jobs = usage.report(db, 1)['jobs']
    for job in ('assistant', 'retirement', 'position', 'compensation', 'vesting'):
        assert jobs[job] == {'accounts': 1, 'repeat_accounts': 0}


def test_product_usage_migration_records_coverage_and_is_reversible():
    import importlib.util
    from pathlib import Path

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import create_engine, inspect

    path = Path(__file__).parents[1] / 'alembic/versions/e7f3c9a5b012_product_usage.py'
    spec = importlib.util.spec_from_file_location('product_usage_migration', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with create_engine('sqlite://').begin() as conn:
        conn.exec_driver_sql('CREATE TABLE users (id INTEGER PRIMARY KEY)')
        conn.exec_driver_sql('CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT)')
        conn.exec_driver_sql("INSERT INTO system_settings VALUES ('existing', 'keep')")
        with Operations.context(MigrationContext.configure(conn)):
            module.upgrade()
        keys = conn.exec_driver_sql('SELECT key FROM system_settings ORDER BY key').scalars().all()
        assert keys == ['existing', usage.STARTED_KEY]
        assert {'product_usage_days', 'product_public_usage_days'} <= set(inspect(conn).get_table_names())
        with Operations.context(MigrationContext.configure(conn)):
            module.downgrade()
        assert inspect(conn).get_table_names() == ['system_settings', 'users']
        assert conn.exec_driver_sql('SELECT value FROM system_settings').scalar_one() == 'keep'



def test_product_usage_does_not_take_a_financial_workspace_lock(client, db_session, monkeypatch):
    from scaffold.web_test_accounts import financial_path
    from tests.conftest import register_user

    assert not financial_path('/api/product-usage/public')
    assert not financial_path('/api/product-usage/account')
    register_user(client, 'staging-principal@example.test')
    monkeypatch.setenv('APP_ENV', 'staging')
    response = client.post('/api/product-usage/account', json={'job': 'position'})
    assert response.status_code == 204
    assert db_session.scalar(select(ProductUsageDay.user_id)) is None


def test_admin_usage_windows_count_only_requested_days_and_respect_privacy(client, monkeypatch):
    from tests.conftest import register_user

    monkeypatch.setenv('ADMIN_EMAIL', 'admin@example.com')
    register_user(client, 'fictional-member@example.test')
    clock(monkeypatch, 10)
    assert client.post('/api/product-usage/public', json={'event': 'demo_opened'}).status_code == 204
    assert client.post('/api/product-usage/account', json={'job': 'position'}).status_code == 204
    clock(monkeypatch, 16)
    assert client.post('/api/product-usage/public', json={'event': 'demo_opened'}).status_code == 204
    assert client.post('/api/product-usage/public', json={'event': 'demo_opened'}, headers={'Sec-GPC': '1'}).status_code == 204
    assert client.post('/api/product-usage/account', json={'job': 'position'}, headers={'DNT': '1'}).status_code == 204
    register_user(client, 'admin@example.com')
    recent = client.get('/api/admin/product-usage?days=1').json()
    week = client.get('/api/admin/product-usage?days=7').json()
    assert recent['window_days'] == 1 and week['window_days'] == 7
    assert recent['public_requests']['demo_opened'] == 1
    assert week['public_requests']['demo_opened'] == 2
    assert recent['jobs']['position']['accounts'] == 0
    assert week['jobs']['position']['accounts'] == 1
