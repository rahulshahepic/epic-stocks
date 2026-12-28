"""Retain the latest 500 bounded application error records."""
from scaffold.models import ErrorLog


def trim(db):
    keep_ids = [row[0] for row in db.query(ErrorLog.id).order_by(ErrorLog.timestamp.desc(), ErrorLog.id.desc()).limit(500).all()]
    if keep_ids:
        db.query(ErrorLog).filter(ErrorLog.id.notin_(keep_ids)).delete(synchronize_session=False)
    else:
        db.query(ErrorLog).delete(synchronize_session=False)
