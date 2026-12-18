"""Per-user row ceilings for the tables a user can grow at will.

The body limit caps a single request and the mutation rate limit caps how fast
requests arrive; neither caps the total. Without a ceiling a patient stream of
perfectly valid writes still fills the shared disk, which takes every other
user down with it. The limits are far above any real holding: an account that
reaches one has stopped tracking equity and started storing data.
"""
from fastapi import HTTPException
from sqlalchemy import func

# Each account has at most ROW_QUOTAS["OAuthGrant"] live families. Retired
# refresh verifiers are bounded per family, rather than by user_id; when full
# the family disconnects instead of forgetting a potentially replayed token.
MAX_RETIRED_REFRESHES_PER_GRANT = 10_000

ROW_QUOTAS = {
    "Grant": 1_000,
    "GrantVesting": 40_000,
    "Loan": 5_000,
    "Price": 2_000,
    "Sale": 10_000,
    "LoanPayment": 10_000,
    "LoanInterestCheckpoint": 60_000,
    # Connections to AI assistants. Twenty is already more assistants than
    # anyone has; the ceiling exists so an account cannot be walked up one
    # authorization at a time.
    "OAuthGrant": 20,
    "MCPTestAccount": 20,
    # Codes are single-use and expire in a minute, so this only ever holds
    # authorizations that were started and not finished.
    "OAuthAuthCode": 50,
    # Dead session lineages from local sign-outs. Owner decision
    # (Rahul, Dec 18, 2026, PR #1050): expiry-based retention with
    # automatic cleanup and monitoring is the approved alternative
    # to enforcing this ceiling as a hard cap. Every row dies at its
    # lineage's absolute session ceiling; expired rows are pruned at
    # the user's next sign-out and globally by the nightly cleanup,
    # whose log line reports the removed count; and a live row is
    # never dropped to make room — forgetting one would resurrect
    # its session. The registered 500 stands as the review figure:
    # 500 live rows is 500 distinct sign-ins within one 90-day
    # ceiling window, each requiring a fully authenticated sign-in.
    "InvalidatedSession": 500,
}


def check_row_quota(db, model, user_id: int, adding: int = 1) -> None:
    """Raise HTTP 409 when this write would push the user past their row ceiling."""
    limit = ROW_QUOTAS.get(model.__name__)
    if limit is None:
        return
    count = db.query(func.count()).select_from(model).filter(model.user_id == user_id).scalar() or 0
    if count + adding > limit:
        label = model.__tablename__.replace("_", " ")
        raise HTTPException(
            status_code=409,
            detail=f"Limit reached: an account can hold at most {limit:,} {label}",
        )


def check_row_count(model, count: int) -> None:
    """Raise HTTP 409 when count alone exceeds the ceiling.

    For the replace-everything paths (import, a clearing wizard submit) where
    the incoming rows are the whole table, so the current rows do not count.
    """
    limit = ROW_QUOTAS.get(model.__name__)
    if limit is not None and count > limit:
        label = model.__tablename__.replace("_", " ")
        raise HTTPException(
            status_code=409,
            detail=f"Limit reached: an account can hold at most {limit:,} {label}",
        )
