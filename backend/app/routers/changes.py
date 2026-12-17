from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from database import get_db
from schemas import InputModel
from pydantic import Field
from scaffold.auth import get_current_user
from scaffold.models import User
from app import product_usage as metrics
from app.changes import ChangeError, apply_changes

router = APIRouter(prefix="/api/changes", tags=["changes"])


class ChangeSet(InputModel):
    changes: list[dict]
    confirm: str | None = None
    # The immutable account ID this change set was prepared for, when
    # the caller established one (the trial carryover). The session
    # cookie is shared across tabs, so a caller's earlier identity
    # check cannot bind the write itself; the operation re-checks the
    # intended account against the account actually making this
    # request. An email is not an identity here: addresses can change
    # on login and case-variant addresses can be distinct accounts,
    # so the binding is the account ID from /api/me, never an email.
    expected_account: str | None = None
    onboarding_token: str | None = Field(default=None, max_length=48)
    from_trial: bool = False


def _require_expected_account(body: ChangeSet, user: User):
    if (body.expected_account is not None
            and body.expected_account != str(user.id)):
        raise HTTPException(
            status_code=409,
            detail={"message": "This change set was prepared for a different account; nothing was saved.", "index": None})


def _run(body: ChangeSet, user: User, db: Session, confirm):
    try:
        return apply_changes(user, db, body.changes, confirm=confirm)
    except ChangeError as exc:
        raise HTTPException(status_code=422, detail={"message": str(exc), "index": exc.index}) from None


@router.post("/preview")
def preview(body: ChangeSet, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """What the change set would do, without saving it."""
    _require_expected_account(body, user)
    return _run(body, user, db, None)


@router.post("/apply")
def apply(body: ChangeSet, request: Request, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Save the change set previewed with this `confirm` token, all or nothing."""
    _require_expected_account(body, user)
    if not body.confirm:
        raise HTTPException(status_code=422, detail={"message": "Preview first and send its confirm token", "index": None})
    result = _run(body, user, db, body.confirm)
    if body.onboarding_token:
        from scaffold import onboarding
        if not metrics.allowed(request):
            onboarding.safely(db, lambda: onboarding.forget(db, body.onboarding_token))
        elif body.changes:
            onboarding.safely(db, lambda: onboarding.saved(db, body.onboarding_token, user))
    if (body.from_trial and result["applied"] and body.changes
            and all(change.get('action') == 'create' for change in body.changes)):
        metrics.record_public(db, request, metrics.PublicEvent.preview_data_saved)
    return result
