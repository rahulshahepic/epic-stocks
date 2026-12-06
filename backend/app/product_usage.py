"""First-party product counts. Reports never include individual usage rows."""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from enum import Enum
import logging

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from scaffold.auth import get_admin_emails
from scaffold.models import InternalTestAccount, ProductPublicUsageDay, ProductUsageDay, ReviewerAccount, SystemSettings, User

logger = logging.getLogger(__name__)
STARTED_KEY = 'product_usage_started_at'
ACCOUNT_DAYS = 90
PUBLIC_DAYS = 180


class Job(str, Enum):
    position = 'position'
    vesting = 'vesting'
    loans = 'loans'
    exit_or_sale = 'exit_or_sale'
    retirement = 'retirement'
    planned_expense = 'planned_expense'
    compensation = 'compensation'
    assistant = 'assistant'


class PublicEvent(str, Enum):
    preview_load = 'preview_load'
    preview_start = 'preview_start'
    preview_computed = 'preview_computed'
    preview_usable = 'preview_usable'
    preview_format_rejected = 'preview_format_rejected'
    preview_reconciliation_blocked = 'preview_reconciliation_blocked'
    preview_incomplete = 'preview_incomplete'
    preview_processing_error = 'preview_processing_error'
    preview_save_clicked = 'preview_save_clicked'
    preview_save_failed = 'preview_save_failed'
    preview_data_saved = 'preview_data_saved'
    demo_opened = 'demo_opened'
    demo_explored = 'demo_explored'
    demo_import_clicked = 'demo_import_clicked'


def now():
    return datetime.now(timezone.utc)


def allowed(request):
    return request is not None and request.headers.get('dnt') != '1' and request.headers.get('sec-gpc') != '1'


def _insert(db, model):
    return (pg_insert if db.get_bind().dialect.name == 'postgresql' else sqlite_insert)(model)


def _eligible():
    return (
        User.is_synthetic.is_(False),
        func.lower(User.email).notin_(get_admin_emails()),
        ~select(ReviewerAccount.user_id).where(ReviewerAccount.user_id == User.id).exists(),
        ~select(InternalTestAccount.user_id).where(InternalTestAccount.user_id == User.id).exists(),
    )


def record_public(db, request, *events: PublicEvent):
    if not allowed(request):
        return
    try:
        today = now().date()
        row = _insert(db, ProductPublicUsageDay).values([
            {'day': today, 'event': event.value, 'count': 1} for event in events
        ])
        db.execute(row.on_conflict_do_update(index_elements=['day', 'event'],
                                             set_={'count': ProductPublicUsageDay.count + 1}))
        db.commit()
    except Exception:
        db.rollback()
        logger.warning('Product public usage counter could not be recorded')


def record_job(db, user_id: int, *jobs: Job):
    today = now().date()
    try:
        if not db.scalar(select(User.id).where(User.id == user_id, *_eligible())):
            return
        # The server chooses the day and accepts a fixed list of jobs. Prune
        # this account on insert too so its row ceiling holds during job outages.
        db.execute(delete(ProductUsageDay).where(
            ProductUsageDay.user_id == user_id, ProductUsageDay.day < today - timedelta(days=ACCOUNT_DAYS - 1)))
        row = _insert(db, ProductUsageDay).values([
            {'user_id': user_id, 'day': today, 'job': job.value} for job in jobs
        ])
        db.execute(row.on_conflict_do_nothing(index_elements=['user_id', 'day', 'job']))
        db.commit()
    except Exception:
        db.rollback()
        logger.warning('Product account usage marker could not be recorded')


def cleanup(db):
    today = now().date()
    db.execute(delete(ProductUsageDay).where(ProductUsageDay.day < today - timedelta(days=ACCOUNT_DAYS - 1)))
    db.execute(delete(ProductPublicUsageDay).where(ProductPublicUsageDay.day < today - timedelta(days=PUBLIC_DAYS - 1)))


def _window(signups, activity, today, days):
    counts = dict(eligible=0, no_result=0, one_day=0, returned=0)
    for user_id, signup in signups:
        end = signup + timedelta(days=days)
        if end >= today:
            continue
        counts['eligible'] += 1
        observed = sum(signup <= day <= end for day in activity.get(user_id, ()))
        key = 'returned' if observed >= 2 else 'one_day' if observed else 'no_result'
        counts[key] += 1
    return counts


def report(db, days: int = 30):
    today = now().date()
    since = today - timedelta(days=days - 1)
    started = db.get(SystemSettings, STARTED_KEY)
    coverage = datetime.fromisoformat(started.value).date() + timedelta(days=1) if started else None
    # Include extra signup weeks for mature cohorts even in a short job report.
    signup_since = max(today - timedelta(days=55), coverage) if coverage else today + timedelta(days=1)
    public = dict.fromkeys((e.value for e in PublicEvent), 0)
    for event, total in db.execute(select(ProductPublicUsageDay.event, func.sum(ProductPublicUsageDay.count))
                                   .where(ProductPublicUsageDay.day.between(since, today))
                                   .group_by(ProductPublicUsageDay.event)):
        if event in public:
            public[event] = total

    job_days = defaultdict(lambda: defaultdict(set))
    activity = defaultdict(set)
    rows = db.execute(select(ProductUsageDay.user_id, ProductUsageDay.day, ProductUsageDay.job)
                      .join(User).where(*_eligible(), ProductUsageDay.day.between(min(since, signup_since), today)))
    for user_id, day, job in rows:
        activity[user_id].add(day)
        if day >= since:
            job_days[job][user_id].add(day)

    weeks = defaultdict(list)
    for user_id, created in db.execute(select(User.id, User.created_at)
                                       .where(*_eligible(), User.created_at >= signup_since)):
        signup = created.date()
        weeks[signup - timedelta(days=signup.weekday())].append((user_id, signup))

    return {
        'window_days': days,
        'timezone': 'UTC',
        'collection_started_at': started.value if started else None,
        'first_full_signup_day': coverage.isoformat() if coverage else None,
        'public_requests': public,
        'jobs': {job.value: {'accounts': len(job_days[job.value]),
                             'repeat_accounts': sum(len(days) >= 2 for days in job_days[job.value].values())}
                 for job in Job},
        'signup_weeks': [{'week_of': week.isoformat(), 'signup_accounts': len(signups),
                          'day_7': _window(signups, activity, today, 7),
                          'day_30': _window(signups, activity, today, 30)}
                         for week, signups in sorted(weeks.items())],
        'definitions': {
            'public_requests': 'Anonymous event totals. Reloads, retries and separate demo loads can count again.',
            'preview_data_saved': 'Confirmed account writes attributed to the preview by the browser. '
                                  'Use the linked opt-in trial counts for verified signup conversion.',
            'jobs': 'Distinct accounts with an observed result or core interaction; repeat means at least two UTC days in the window.',
            'signup_weeks': 'Monday UTC, last 56 signup days since collection began. Only mature accounts enter each window. '
                            'One day means one observed day of core activity, regardless of count or job.',
            'day_windows': 'Signup day through day 7 or 30 inclusive. The current UTC day is incomplete.',
            'coverage': 'First-party events honoring Do Not Track and Global Privacy Control; no backfill. '
                        'Site admin, synthetic, internal test and reviewer accounts are excluded.',
        },
    }


_MCP_JOBS = {
    'run_retirement_simulation': Job.retirement,
    'show_retirement': Job.retirement,
    'compare_retirement_scenarios': Job.retirement,
    'refresh_retirement_view': Job.retirement,
    'plan_life_events': Job.planned_expense,
    'estimate_sale': Job.exit_or_sale,
}
_MCP_DATA = {
    'list_grants': (Job.vesting, 'grants'),
    'list_loans': (Job.loans, 'loans'),
    'get_compensation': (Job.compensation, 'entries'),
    'calculate_compensation': (Job.compensation, 'rows'),
    'show_compensation': (Job.compensation, 'rows'),
    'refresh_compensation': (Job.compensation, 'rows'),
}


def observe_mcp(db, request, user_id, name, payload):
    if not allowed(request) or not isinstance(payload, dict):
        return
    job = _MCP_JOBS.get(name)
    if name in ('show_equity', 'refresh_equity_view') and isinstance(payload.get('data'), dict):
        name = {'summary': 'get_dashboard', 'grants': 'list_grants',
                'loans': 'list_loans', 'events': 'list_events'}.get(payload.get('view'))
        payload = payload['data']
    if name in _MCP_DATA:
        result_job, field = _MCP_DATA[name]
        if payload.get(field):
            job = result_job
    elif name == 'get_dashboard' and payload.get('account_empty') is False:
        job = Job.position
    elif name == 'list_events' and any(event.get('event_type') == 'Vesting' for event in payload.get('events', ())):
        job = Job.vesting
    if job:
        record_job(db, user_id, Job.assistant, job)
    elif name == 'apply_changes' and payload.get('applied') and payload.get('changes'):
        record_job(db, user_id, Job.assistant)
