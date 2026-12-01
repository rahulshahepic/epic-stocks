"""Email notification preference endpoints."""
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from database import get_db
from scaffold.models import User, EmailPreference
from scaffold.auth import get_current_user

router = APIRouter(prefix="/api/notifications", tags=["notifications"])


@router.get("/announcements")
def get_announcement_pref(user: User = Depends(get_current_user)):
    return {"enabled": user.announcement_email_enabled}


@router.put("/announcements")
def set_announcement_pref(enabled: bool, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    user.announcement_email_enabled = enabled
    db.commit()
    return {"enabled": enabled}


@router.get("/email")
def get_email_pref(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
    return {
        "enabled": bool(pref.enabled) if pref else False,
        "advance_days": (pref.advance_days or 0) if pref else 0,
        "annual_summary_enabled": bool(pref.annual_summary_enabled) if pref else False,
        "offers_dismissed": bool(user.notification_offer_dismissed),
    }


@router.put("/email")
def set_email_pref(enabled: bool, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
    if pref:
        pref.enabled = int(enabled)
    else:
        pref = EmailPreference(user_id=user.id, enabled=int(enabled))
        db.add(pref)
    db.commit()
    return {
        "enabled": bool(pref.enabled),
        "advance_days": pref.advance_days or 0,
    }


@router.put("/advance-days")
def set_advance_days(advance_days: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Set how many days in advance to send notifications (0 = day-of, 7 = one week before)."""
    advance_days = max(0, min(advance_days, 30))
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
    if pref:
        pref.advance_days = advance_days
    else:
        pref = EmailPreference(user_id=user.id, enabled=0, advance_days=advance_days)
        db.add(pref)
    db.commit()
    return {
        "enabled": bool(pref.enabled),
        "advance_days": pref.advance_days or 0,
    }


@router.put("/annual-summary")
def set_annual_summary_pref(enabled: bool, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    pref = db.query(EmailPreference).filter(EmailPreference.user_id == user.id).first()
    if pref is None:
        pref = EmailPreference(user_id=user.id, enabled=0)
        db.add(pref)
    pref.annual_summary_enabled = int(enabled)
    db.commit()
    return {"annual_summary_enabled": bool(pref.annual_summary_enabled)}
