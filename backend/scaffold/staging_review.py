"""Stage-only review accounts using the browser's own HttpOnly cookie.

The pairing ID is a correlation value, not a credential. Only a browser
holding its independently generated secret can redeem the one-use binding.
"""
from datetime import datetime, timedelta, timezone
import hmac
import re
import secrets

from sqlalchemy import or_, update
from sqlalchemy.exc import IntegrityError

from scaffold import test_users
from scaffold.auth import TOKEN_TYPE_SESSION, get_admin_emails, sign_jwt
from scaffold.models import InternalTestAccount, StagingReviewPair, User
from scaffold.oauth import admin_actions
from scaffold.oauth.models import OAuthGrant
from scaffold.oauth.scopes import review_agent
from scaffold.oauth.settings import mcp_enabled
from scaffold.synthetic_accounts import account_lock, is_staging
from services import diagnostics, staging_review_claims

PAIR_TTL = timedelta(minutes=5)
SESSION_TTL = timedelta(hours=1)
ACCOUNT_DAYS = 7
MAX_PENDING = 8
BROWSER_TTL_SECONDS = 600
LOGIN_PATH = "/staging-review-login"


def _now():
    return datetime.now(timezone.utc)


def _live_grant(db, grant_id, expected_agent=None):
    if not is_staging() or not mcp_enabled():
        raise ValueError("Staging review access is unavailable.")
    grant = db.get(OAuthGrant, grant_id, populate_existing=True)
    agent = review_agent(grant.scope) if grant else None
    owner = db.get(User, grant.user_id, populate_existing=True) if grant else None
    if (not agent or (expected_agent and agent != expected_agent) or not owner or owner.is_synthetic
            or owner.email.lower() not in get_admin_emails() or grant.session_version != owner.session_version
            or not grant.refresh_expires_at or test_users.aware(grant.refresh_expires_at) <= _now()):
        raise ValueError("This named staging review grant is unauthorized, expired or revoked.")
    return grant, owner, agent


def _actor(grant, owner, via="mcp"):
    return admin_actions.Actor(via=via, email=owner.email, grant_id=grant.id, client_name=grant.client_name)


def _account(db, account_id):
    if type(account_id) is not int or account_id < 1:
        raise ValueError("A valid fictional review account ID is required.")
    row = db.get(InternalTestAccount, account_id, populate_existing=True)
    if not row or not row.review_pr or not row.review_implementer:
        raise ValueError("Not a staging PR review account.")
    user = db.get(User, row.user_id, populate_existing=True)
    if not test_users.active(db, user):
        raise ValueError("The review account is expired or revoked.")
    return row, user


def prepare(db, grant_id, number, head, scenario):
    grant, owner, agent = _live_grant(db, grant_id)
    staging_review_claims.verify(number, head, agent, reviewer=False)
    before = db.query(InternalTestAccount).filter_by(review_pr=number).first()
    if before:
        row, _ = _account(db, before.id)
        if row.review_implementer != agent or row.scenario != scenario:
            raise ValueError("PR already has a different review fixture. Ask the operator to reset or remove it.")
        return _receipt(row, head)
    # Generate a verifier with the existing account implementation. Discard
    # the random password before provisioning: no password is ever delivered.
    digest = test_users.credentials()[1]
    def change():
        _live_grant(db, grant_id, agent)
        data = test_users.grant_access(db, {"label": f"PR #{number} staging review",
            "scenario": scenario, "days": ACCOUNT_DAYS, "credential_hash": digest})
        row = db.get(InternalTestAccount, data["id"])
        row.review_pr, row.review_implementer = number, agent
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise ValueError("Another review fixture was prepared; reload the PR account.") from None
        result = _receipt(row, head)
        return result, result
    return admin_actions._run(db, _actor(grant, owner), "staging_review_prepare", "test_user", None, None, change)


def _receipt(row, head):
    return {"id": row.id, "account_id": row.id, "pr": row.review_pr, "head": head, "scenario": row.scenario,
            "implementer": row.review_implementer, "expires_at": test_users.aware(row.expires_at).isoformat(),
            "environment": "staging", "api_build": diagnostics.identity()["api_build"], "browser_url": "https://staging.epic-stocks.com" + LOGIN_PATH}


def browser_secret():
    # Stateless signed issuance time means a copied/expired cookie cannot
    # become a fresh challenge again after the server prunes an old pairing.
    challenge = f"{int(_now().timestamp())}.{secrets.token_urlsafe(32)}"
    return challenge + "." + test_users.verifier("staging-review-challenge:" + challenge)


def valid_browser_secret(secret):
    if not isinstance(secret, str) or not re.fullmatch(r"[0-9]{1,12}\.[A-Za-z0-9_-]{43}\.[0-9a-f]{64}", secret):
        return False
    challenge, signature = secret.rsplit(".", 1)
    issued = int(challenge.split(".", 1)[0])
    return (0 <= int(_now().timestamp()) - issued < BROWSER_TTL_SECONDS
            and hmac.compare_digest(signature, test_users.verifier("staging-review-challenge:" + challenge)))


def pair_id(secret):
    # No caller can recover the browser's random secret from the public ID.
    return test_users.verifier("staging-review-browser:" + secret)


def authorize(db, grant_id, account_id, head, correlation, *, reviewer):
    grant, owner, agent = _live_grant(db, grant_id)
    if not isinstance(correlation, str) or not re.fullmatch(r"[0-9a-f]{64}", correlation):
        raise ValueError("A valid browser pairing ID is required.")
    if type(reviewer) is not bool:
        raise ValueError("Select implementer or independent reviewer.")
    row, user = _account(db, account_id)
    if not reviewer and row.review_implementer != agent:
        raise ValueError("Only the preparing implementer may use an implementer pairing.")
    if reviewer and row.review_implementer == agent:
        raise ValueError("The preparing implementer cannot use an independent reviewer pairing.")
    generation = row.generation
    staging_review_claims.verify(row.review_pr, head, agent, reviewer=reviewer)
    # Bound the number of active requests; the anonymous browser endpoint
    # creates no DB rows. Only a separately authorized MCP grant can allocate.
    def change():
        _live_grant(db, grant_id, agent)
        current, _ = _account(db, account_id)
        if current.generation != generation:
            raise ValueError("The fixture changed; start again.")
        if db.get(StagingReviewPair, correlation):
            raise ValueError("This browser pairing ID was already used. Start a new pairing.")
        if db.query(StagingReviewPair).filter_by(grant_id=grant_id, consumed_at=None).filter(
                StagingReviewPair.expires_at > _now()).count() >= MAX_PENDING:
            raise ValueError("Too many pending browser pairings; wait for expiry.")
        db.add(StagingReviewPair(id=correlation, account_id=row.id, grant_id=grant.id,
                                agent=agent, generation=row.generation, head=head, reviewer=reviewer,
                                expires_at=_now() + PAIR_TTL))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise ValueError("This pairing was already authorized or the grant was revoked.") from None
        result = {"id": row.id, "account_id": row.id, "pr": row.review_pr, "head": head, "agent": agent,
                  "reviewer": reviewer, "environment": "staging", "api_build": diagnostics.identity()["api_build"], "expires_in_seconds": int(PAIR_TTL.total_seconds()),
                  "next": "Use Continue in the same browser tab. No credential is returned."}
        return result, result
    with account_lock(db, user.id):
        return admin_actions._run(db, _actor(grant, owner), "staging_review_pair", "test_user", row.id, None, change)


def _pending(db, correlation):
    pair = db.get(StagingReviewPair, correlation, populate_existing=True)
    if not pair or pair.consumed_at or test_users.aware(pair.expires_at) <= _now():
        raise ValueError("No active approval for this browser. Authorize the displayed ID or start a new pairing.")
    grant, owner, agent = _live_grant(db, pair.grant_id, pair.agent)
    row, user = _account(db, pair.account_id)
    if row.generation != pair.generation:
        raise ValueError("The review fixture changed; start a new pairing.")
    return pair, grant, owner, agent, row, user


def redeem(db, correlation):
    pair, grant, owner, agent, row, user = _pending(db, correlation)
    staging_review_claims.verify(row.review_pr, pair.head, agent, reviewer=pair.reviewer)
    def change():
        current, _, _, _, _, current_user = _pending(db, correlation)
        at = _now()
        until = min(at + SESSION_TTL, test_users.aware(row.expires_at), test_users.aware(grant.refresh_expires_at))
        # One update wins, even across workers. No cookie is minted until the
        # consumed state and session expiration have committed.
        changed = db.execute(update(StagingReviewPair).where(
            StagingReviewPair.id == correlation, StagingReviewPair.consumed_at.is_(None),
            StagingReviewPair.expires_at > at).values(consumed_at=at, session_expires_at=until).execution_options(synchronize_session=False))
        if changed.rowcount != 1:
            raise ValueError("Browser pairing expired or was already redeemed.")
        row.last_login_at = at
        db.commit()
        test_users.audit_login(db, current_user.id, "success")
        token = sign_jwt({"sub": str(current_user.id), "sv": current_user.session_version,
                          "siat": int(at.timestamp()), "exp": int(until.timestamp()), "typ": TOKEN_TYPE_SESSION,
                          "review_pair": current.id})
        return token, {"id": row.id, "pr": row.review_pr, "head": current.head, "agent": agent,
                       "reviewer": current.reviewer, "environment": "staging"}
    with account_lock(db, user.id):
        return admin_actions._run(db, _actor(grant, owner, "browser"), "staging_review_redeem", "test_user", row.id, None, change)


def check_session(db, user, correlation):
    if not isinstance(correlation, str):
        raise ValueError("Review session expired or revoked.")
    pair = db.get(StagingReviewPair, correlation, populate_existing=True)
    if not pair or not pair.consumed_at or not pair.session_expires_at or test_users.aware(pair.session_expires_at) <= _now():
        raise ValueError("Review session expired or revoked.")
    _live_grant(db, pair.grant_id, pair.agent)
    row, bound = _account(db, pair.account_id)
    if user.id != bound.id or row.generation != pair.generation:
        raise ValueError("Review session expired or revoked.")


def prune(db):
    now = _now()
    return db.query(StagingReviewPair).filter(or_(
        (StagingReviewPair.consumed_at.is_(None)) & (StagingReviewPair.expires_at <= now),
        StagingReviewPair.session_expires_at <= now,
    )).delete(synchronize_session=False)
