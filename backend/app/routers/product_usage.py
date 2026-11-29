"""App event entry points. Event bodies accept fixed labels only."""
from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app import product_usage as metrics
from database import get_db
from scaffold.auth import get_admin_user, get_current_user
from scaffold.client_ip import client_ip
from scaffold.models import User
from scaffold.rate_limit import check_rate_ip_shared
from scaffold.synthetic_accounts import requires_synthetic

router = APIRouter(tags=['product usage'])


class PublicSignal(BaseModel):
    model_config = {'extra': 'forbid'}
    event: Literal['preview_load', 'preview_save_clicked', 'preview_save_failed',
                   'demo_opened', 'demo_explored', 'demo_import_clicked']


class AccountSignal(BaseModel):
    model_config = {'extra': 'forbid'}
    job: metrics.Job


@router.post('/api/product-usage/public', status_code=204)
def public_signal(signal: PublicSignal, request: Request, db: Session = Depends(get_db)):
    if metrics.allowed(request):
        check_rate_ip_shared(client_ip(request), 'product_usage_public', max_calls=600, window_secs=300)
        metrics.record_public(db, request, metrics.PublicEvent(signal.event))
    return Response(status_code=204)


@router.post('/api/product-usage/account', status_code=204)
def account_signal(signal: AccountSignal, request: Request, user: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    # Telemetry never needs a financial workspace or its account lock.
    if metrics.allowed(request) and not requires_synthetic() and signal.job != metrics.Job.assistant:
        metrics.record_job(db, user.id, signal.job)
    return Response(status_code=204)


@router.get('/api/admin/product-usage')
def product_usage_report(days: int = Query(30, ge=1, le=56),
                         admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    from scaffold.routers.admin import trial_funnel

    report = metrics.report(db, days)
    trial = trial_funnel(days=days, admin=admin, db=db)
    fields = trial.model_dump(exclude={'activation', 'days', 'conversion_rate'})
    cutoff = metrics.now().date() - timedelta(days=days - 1)
    rows = [day for day in trial.days if date.fromisoformat(day.day) >= cutoff]
    legacy = {key: sum(getattr(day, key) for day in rows) for key in fields}
    # This historical field also counts saves by existing accounts.
    legacy['carryover_reports'] = legacy.pop('signups_from_trial')
    linked = trial.activation
    trial_counts = dict.fromkeys(linked['totals'], 0)
    for cohort in linked['cohorts']:
        if cohort['entrypoint'] == 'trial':
            for key, count in cohort['counts'].items():
                trial_counts[key] += count
    return {**report, 'legacy_preview_request_totals': legacy, 'opt_in_onboarding': linked,
            'opt_in_trial_counts': trial_counts}
