from datetime import datetime, date, timezone
from sqlalchemy import Integer, String, Float, BigInteger, Date, DateTime, ForeignKey, Boolean, JSON, LargeBinary, Text, UniqueConstraint, Index, text
from sqlalchemy.orm import Mapped, mapped_column, reconstructor, relationship, validates
from database import Base
from scaffold.crypto import (
    EncryptedFloat, EncryptedInt, EncryptedString, EncryptedDate, EncryptedJSON,
    provision_user_key,
)


def _new_user_key(context) -> str | None:
    """Per-user data key for a row being inserted, or None when encryption is off.

    A column default rather than something each caller remembers: a user without
    a key writes plaintext, and that is exactly the failure the encrypted columns
    exist to prevent.
    """
    return provision_user_key(context.connection)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    is_synthetic: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0", nullable=False)
    email: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    provider_name: Mapped[str] = mapped_column(String, nullable=False, server_default="google")
    google_id: Mapped[str] = mapped_column(String, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String, nullable=True)
    picture: Mapped[str] = mapped_column(String, nullable=True)
    encrypted_key: Mapped[str | None] = mapped_column(String, nullable=True, default=_new_user_key)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))
    last_login: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    is_admin: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    is_content_admin: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    last_notified_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    notification_offer_dismissed: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    announcement_email_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="1", nullable=False)
    annual_summary_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    statement_reminder_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    price_reminder_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Bumped by "sign out everywhere" to invalidate all outstanding JWTs. Tokens
    # carry the value at issue time; mismatch = forced re-login.
    session_version: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    # Every confirmed account edit advances this even if the values are unchanged.
    change_confirmation_version: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    # Profile / preferences (added for Retirement Simulator).
    # date_of_birth drives "current age" on the simulator and SS/Medicare timing.
    # deferred=True prevents decryption with the wrong key when another user's
    # request loads this row (e.g. /api/me loading inviter profiles).
    date_of_birth: Mapped[date | None] = mapped_column(EncryptedDate, nullable=True, deferred=True)
    # JSON blob of saved retirement-sim parameters (one per user, latest wins).
    retirement_params: Mapped[dict | None] = mapped_column(EncryptedJSON, nullable=True, deferred=True)
    # Per-year salary/bonus entries for total comp calculator. Keys are year strings.
    comp_entries: Mapped[dict | None] = mapped_column(EncryptedJSON, nullable=True, deferred=True)
    # Whether this person wants push where their devices allow it. This is
    # intent only, never state: a subscription can only be created by a device,
    # after that device grants permission, so a user-level flag can never mean
    # "push is on". It exists to decide whether to offer push on a device that
    # has not been asked yet.
    notify_push_intent: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    # Owner's saved dashboard view preferences (date mode / specific date / range).
    # Plain JSON — display state only, no financial data.
    dashboard_prefs: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    __table_args__ = (UniqueConstraint("provider_name", "google_id", name="uq_users_provider_sub"),)

    grants: Mapped[list["Grant"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    loans: Mapped[list["Loan"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    prices: Mapped[list["Price"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    push_subscriptions: Mapped[list["PushSubscription"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    email_preference: Mapped["EmailPreference | None"] = relationship(back_populates="user", cascade="all, delete-orphan", uselist=False)
    sales: Mapped[list["Sale"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    loan_payments: Mapped[list["LoanPayment"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    tax_settings: Mapped["TaxSettings | None"] = relationship(back_populates="user", cascade="all, delete-orphan", uselist=False)
    sent_invitations: Mapped[list["Invitation"]] = relationship(foreign_keys="[Invitation.inviter_id]", back_populates="inviter", cascade="all, delete-orphan")
    received_invitations: Mapped[list["Invitation"]] = relationship(foreign_keys="[Invitation.invitee_id]", back_populates="invitee")


class MCPTestAccount(Base):
    """Isolated fixtures; a null grant identifies the owner's browser workspace."""
    __tablename__ = "mcp_test_accounts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    grant_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("oauth_grants.id", ondelete="CASCADE"), unique=True, nullable=True)
    synthetic_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    scenario: Mapped[str] = mapped_column(String(30), nullable=False)
    fixture_version: Mapped[int] = mapped_column(Integer, nullable=False)
    generation: Mapped[str] = mapped_column(String(36), nullable=False)
    last_used_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)
    __table_args__ = (Index("uq_mcp_test_browser_owner", "user_id", unique=True,
                           sqlite_where=text("grant_id IS NULL"), postgresql_where=text("grant_id IS NULL")),)


class ReviewerAccount(Base):
    __tablename__ = "reviewer_accounts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    login: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    platform: Mapped[str] = mapped_column(String(12), nullable=False)
    scenario: Mapped[str] = mapped_column(String(20), nullable=False)
    fixture_version: Mapped[int] = mapped_column(Integer, nullable=False)
    generation: Mapped[str] = mapped_column(String(32), nullable=False)
    credential_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ReviewerLoginAudit(Base):
    """Bounded daily auth counters, separate from the management journal."""
    __tablename__ = "reviewer_login_audit"
    bucket: Mapped[str] = mapped_column(String(80), primary_key=True)
    user_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id"), nullable=True, index=True)
    outcome: Mapped[str] = mapped_column(String(10), nullable=False)
    count: Mapped[int] = mapped_column(Integer, nullable=False)
    last_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)


class InternalTestAccount(Base):
    """Internal validation identities (#827): an admin-provisioned fictional
    account an operator signs in as to run prod-shaped workflows (export,
    deletion, OAuth authorize/revoke) without borrowing a directory
    reviewer's identity or touching a real user's account. A separate kind
    from ReviewerAccount in storage, lifecycle and admin UI."""
    __tablename__ = "internal_test_accounts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    login: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    label: Mapped[str] = mapped_column(String(80), nullable=False)
    scenario: Mapped[str] = mapped_column(String(20), nullable=False)
    fixture_version: Mapped[int] = mapped_column(Integer, nullable=False)
    generation: Mapped[str] = mapped_column(String(32), nullable=False)
    credential_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    review_pr: Mapped[int | None] = mapped_column(Integer, nullable=True)
    __table_args__ = (UniqueConstraint("review_pr", name="uq_internal_test_review_pr"),)


class StagingReviewPair(Base):
    """Public correlation ID: the redemption secret stays in the browser."""
    __tablename__ = "staging_review_pairs"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    account_id: Mapped[int] = mapped_column(Integer, ForeignKey("internal_test_accounts.id", ondelete="CASCADE"), index=True)
    grant_id: Mapped[int] = mapped_column(Integer, ForeignKey("oauth_grants.id", ondelete="CASCADE"), index=True)
    generation: Mapped[str] = mapped_column(String(32), nullable=False)
    head: Mapped[str] = mapped_column(String(40), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    session_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class InternalTestLoginAudit(Base):
    """Bounded daily auth counters, separate from the management journal."""
    __tablename__ = "internal_test_login_audit"
    bucket: Mapped[str] = mapped_column(String(80), primary_key=True)
    user_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id"), nullable=True, index=True)
    outcome: Mapped[str] = mapped_column(String(10), nullable=False)
    count: Mapped[int] = mapped_column(Integer, nullable=False)
    last_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)


class InvalidatedSession(Base):
    """A session lineage (user + sid) ended by a local sign-out.

    Local logout clears the browser's cookies, but a refresh already
    in flight in another tab of the same browser can rewrite the
    shared cookie afterwards, and a tab opened mid-sign-out can start
    one. Recording the lineage here makes the server refuse that
    session wherever it is presented, until its absolute expiry.
    Other sessions of the same user (other devices, other sid) are
    unaffected; sign-out-everywhere uses session_version instead."""
    __tablename__ = "invalidated_sessions"
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    sid: Mapped[str] = mapped_column(String(32), primary_key=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)


class Grant(Base):
    __tablename__ = "grants"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    year: Mapped[int] = mapped_column(Integer, nullable=False)
    type: Mapped[str] = mapped_column(String, nullable=False)
    shares: Mapped[int] = mapped_column(EncryptedInt, nullable=False)
    price: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    vest_start: Mapped[date] = mapped_column(Date, nullable=False)
    periods: Mapped[int] = mapped_column(Integer, nullable=False)
    exercise_date: Mapped[date] = mapped_column(Date, nullable=False)
    dp_shares: Mapped[int] = mapped_column(EncryptedInt, default=0)
    election_83b: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0", nullable=False)
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    __mapper_args__ = {"version_id_col": version}

    @validates("dp_shares")
    def validate_dp_shares(self, _key, value):
        if value is not None and value > 0:
            raise ValueError("dp_shares must be zero or negative")
        return value

    @reconstructor
    def normalize_legacy_dp_shares(self):
        # Interpret a legacy positive value as the obsolete encoding for
        # handed-back shares; every current write path rejects that sign.
        if self.dp_shares is not None and self.dp_shares > 0:
            self.__dict__["dp_shares"] = -self.dp_shares

    user: Mapped["User"] = relationship(back_populates="grants")
    # The schedule itself. vest_start/periods above are its summary (first date,
    # number of dates), kept in step by services.vesting.set_schedule and used only
    # for display, templates and the workbook columns.
    vesting: Mapped[list["GrantVesting"]] = relationship(
        back_populates="grant", cascade="all, delete-orphan", lazy="selectin",
        order_by="GrantVesting.date")


class GrantVesting(Base):
    """One vesting date of one grant. A leave of absence moves a row; nothing
    recomputes it from a formula once it is written."""
    __tablename__ = "grant_vestings"
    __table_args__ = (UniqueConstraint("grant_id", "date", name="uq_grant_vesting_date"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    grant_id: Mapped[int] = mapped_column(Integer, ForeignKey("grants.id", ondelete="CASCADE"), nullable=False, index=True)
    date: Mapped[date] = mapped_column(Date, nullable=False)
    shares: Mapped[int] = mapped_column(EncryptedInt, nullable=False)

    grant: Mapped["Grant"] = relationship(back_populates="vesting")


class Loan(Base):
    __tablename__ = "loans"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    grant_year: Mapped[int] = mapped_column(Integer, nullable=False)
    grant_type: Mapped[str] = mapped_column(String, nullable=False)
    loan_type: Mapped[str] = mapped_column(String, nullable=False)
    loan_year: Mapped[int] = mapped_column(Integer, nullable=False)
    amount: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    interest_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    due_date: Mapped[date] = mapped_column(Date, nullable=False)
    loan_number: Mapped[str] = mapped_column(EncryptedString, nullable=True)
    refinances_loan_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("loans.id"), nullable=True)
    # When the money was actually advanced, from the loan agreement. Interest
    # accrues from here; left empty, app/loan_projection.py infers it.
    disbursed_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    __mapper_args__ = {"version_id_col": version}

    user: Mapped["User"] = relationship(back_populates="loans")
    interest_checkpoints: Mapped[list["LoanInterestCheckpoint"]] = relationship(
        back_populates="loan", cascade="all, delete-orphan", lazy="selectin")


class LoanInterestCheckpoint(Base):
    __tablename__ = "loan_interest_checkpoints"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    loan_id: Mapped[int] = mapped_column(Integer, ForeignKey("loans.id", ondelete="CASCADE"), nullable=False, index=True)
    statement_date: Mapped[date] = mapped_column(Date, nullable=False)
    accrued_through: Mapped[date] = mapped_column(Date, nullable=False)
    accrued_interest: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    source: Mapped[str | None] = mapped_column(EncryptedString, nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    __mapper_args__ = {"version_id_col": version}
    __table_args__ = (UniqueConstraint("loan_id", "accrued_through", name="uq_loan_interest_cutoff"),)
    loan: Mapped["Loan"] = relationship(back_populates="interest_checkpoints")



class Price(Base):
    __tablename__ = "prices"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    effective_date: Mapped[date] = mapped_column(Date, nullable=False)
    price: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    is_estimate: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0", nullable=False)
    expected_announcement_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    announced_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    # When the "enter the announced price" reminder was delivered; cleared when the
    # expected announcement date moves or the price becomes an estimate again.
    announcement_notified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    __mapper_args__ = {"version_id_col": version}
    __table_args__ = (
        UniqueConstraint("user_id", "effective_date", name="uq_prices_user_effective_date"),
    )

    user: Mapped["User"] = relationship(back_populates="prices")


class PushSubscription(Base):
    __tablename__ = "push_subscriptions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    endpoint: Mapped[str] = mapped_column(String, nullable=False, unique=True)
    p256dh: Mapped[str] = mapped_column(String, nullable=False)
    auth: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))

    user: Mapped["User"] = relationship(back_populates="push_subscriptions")


class EmailPreference(Base):
    __tablename__ = "email_preferences"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    enabled: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    annual_summary_enabled: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    advance_days: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))

    user: Mapped["User"] = relationship(back_populates="email_preference")


class EmailAnnouncement(Base):
    __tablename__ = "email_announcements"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    subject: Mapped[str] = mapped_column(String(160))
    body: Mapped[str] = mapped_column(Text)
    sender: Mapped[str] = mapped_column(String)
    audience: Mapped[str] = mapped_column(String(8))
    recipient_count: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    send_round: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class EmailAnnouncementRecipient(Base):
    __tablename__ = "email_announcement_recipients"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    announcement_id: Mapped[int] = mapped_column(ForeignKey("email_announcements.id", ondelete="CASCADE"), index=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    email_fingerprint: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(12), index=True)
    claimed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Sale(Base):
    __tablename__ = "sales"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    date: Mapped[date] = mapped_column(Date, nullable=False)
    shares: Mapped[int] = mapped_column(EncryptedInt, nullable=False)
    price_per_share: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    notes: Mapped[str] = mapped_column(EncryptedString, nullable=False, default="")
    # If set, this sale was generated to cover this loan's payoff.
    loan_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("loans.id", ondelete="SET NULL"), nullable=True, index=True)
    # True while this row is the app's own computed payoff figure. Cleared the
    # moment the user edits the date, shares or price, because from then on the
    # number is theirs and `_regenerate_future_payoff_sales` must not rewrite or
    # delete it behind them.
    is_generated: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0", nullable=False)
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    __mapper_args__ = {"version_id_col": version}
    # Per-sale tax rate overrides (null = fall back to user's TaxSettings)
    federal_income_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    federal_lt_cg_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    federal_st_cg_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    niit_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    state_income_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    state_lt_cg_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    state_st_cg_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    lt_holding_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    lot_selection_method: Mapped[str | None] = mapped_column(String, nullable=True)
    # Manual lot allocation: [{vest_date, grant_year, grant_type, basis_price, shares}, ...]
    # Encrypted: basis_price is a per-share dollar figure and shares is a holding size,
    # which is exactly what the other columns on this table are encrypted to protect.
    lot_overrides: Mapped[dict | None] = mapped_column(EncryptedJSON, nullable=True)
    # Groups related sales created together (e.g. payoff + cash-out from one plan)
    sale_plan_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # User-recorded actual tax paid; overrides estimated tax in display for past sales
    actual_tax_paid: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    niit_filing_status: Mapped[str | None] = mapped_column(String(40), nullable=True)
    niit_pre_sale_magi: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    niit_income_source: Mapped[str | None] = mapped_column(String(20), nullable=True)

    user: Mapped["User"] = relationship(back_populates="sales")


class LoanPayment(Base):
    """User-recorded early cash payment against a loan (reduces final payoff balance)."""
    __tablename__ = "loan_payments"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    loan_id: Mapped[int] = mapped_column(Integer, ForeignKey("loans.id", ondelete="CASCADE"), nullable=False, index=True)
    date: Mapped[date] = mapped_column(Date, nullable=False)
    amount: Mapped[float] = mapped_column(EncryptedFloat, nullable=False)
    notes: Mapped[str] = mapped_column(EncryptedString, nullable=False, default="")
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    __mapper_args__ = {"version_id_col": version}

    user: Mapped["User"] = relationship(back_populates="loan_payments")


DEFAULT_SALE_LOT_ORDER = "lifo"
DEFAULT_LT_HOLDING_DAYS = 365


class TaxSettings(Base):
    __tablename__ = "tax_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    federal_income_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.37)
    federal_lt_cg_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.20)
    federal_st_cg_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.37)
    niit_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.038)
    state_income_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.0765)
    state_lt_cg_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.0536)
    state_st_cg_rate: Mapped[float] = mapped_column(EncryptedFloat, nullable=False, default=0.0765)
    lt_holding_days: Mapped[int] = mapped_column(Integer, nullable=False, default=DEFAULT_LT_HOLDING_DAYS)
    lot_selection_method: Mapped[str] = mapped_column(String, nullable=False, default=DEFAULT_SALE_LOT_ORDER)
    loan_payoff_method: Mapped[str] = mapped_column(String, nullable=False, default='epic_lifo')
    prefer_stock_dp: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    deduct_investment_interest: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    investment_interest_method: Mapped[str] = mapped_column(String, nullable=False, default="accrual", server_default="accrual")
    deduction_excluded_years: Mapped[list | None] = mapped_column(JSON, nullable=True, default=None)
    # Projection assumptions (app/loan_projection.py). Null rate = the latest
    # Interest-loan rate on record; null withholding = 0.52.
    tax_withholding_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    projected_loan_rate: Mapped[float | None] = mapped_column(EncryptedFloat, nullable=True)
    exit_payoff_lag_days: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")

    user: Mapped["User"] = relationship(back_populates="tax_settings")


class ImportBackup(Base):
    """Snapshot of user data taken immediately before an import, for recovery."""
    __tablename__ = "import_backups"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    # JSON snapshot: {"grants": [...], "prices": [...], "loans": [...]}
    data_json: Mapped[str] = mapped_column(EncryptedString, nullable=False)


class BlockedEmail(Base):
    __tablename__ = "blocked_emails"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    email: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    reason: Mapped[str] = mapped_column(String, nullable=True)
    blocked_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))


class ErrorLog(Base):
    __tablename__ = "error_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    method: Mapped[str] = mapped_column(String, nullable=True)
    path: Mapped[str] = mapped_column(String, nullable=True)
    error_type: Mapped[str] = mapped_column(String, nullable=True)
    error_message: Mapped[str] = mapped_column(String, nullable=True)
    traceback: Mapped[str] = mapped_column(String, nullable=True)
    user_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Short opaque id handed to the client in the 500 body. A user report that
    # carries one points straight at this row.
    error_ref: Mapped[str | None] = mapped_column(String, nullable=True, index=True)
    # Triage, not deletion: a resolved row keeps its traceback for the record,
    # and the admin connector's scan lists only unresolved ones by default.
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    resolved_by: Mapped[str | None] = mapped_column(String, nullable=True)
    resolved_note: Mapped[str | None] = mapped_column(String, nullable=True)


class UserReport(Base):
    """A problem reported by a person, from inside or outside a session.

    Deliberately not ErrorLog: error_logs is trimmed to the newest 500 rows
    nightly, and a report someone took the trouble to write must not be swept
    away by a burst of server exceptions. Never holds financial data — the
    module docstring in scaffold/routers/reports.py defines what may be sent.
    """
    __tablename__ = "user_reports"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    message: Mapped[str] = mapped_column(String, nullable=False)
    # Where it happened and what shape of failure prompted it.
    path: Mapped[str | None] = mapped_column(String, nullable=True)
    source: Mapped[str] = mapped_column(String, nullable=False, server_default="manual")
    error_ref: Mapped[str | None] = mapped_column(String, nullable=True, index=True)
    error_message: Mapped[str | None] = mapped_column(String, nullable=True)
    # Only populated when the reporter ticked "include details" (default off).
    include_details: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    user_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    email: Mapped[str | None] = mapped_column(String, nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String, nullable=True)
    app_version: Mapped[str | None] = mapped_column(String, nullable=True)
    client_log: Mapped[str | None] = mapped_column(String, nullable=True)
    # Abuse control only — a salted hash, never the address itself. Behind a
    # reverse proxy this is the proxy's address, so it only distinguishes
    # reporters on a directly-exposed deployment.
    ip_hash: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, nullable=False, default="new", server_default="new", index=True)


class SensitiveReport(Base):
    __tablename__ = "sensitive_reports"

    report_id: Mapped[int] = mapped_column(ForeignKey("user_reports.id", ondelete="CASCADE"), primary_key=True)
    # Used for erasure only. Whether identity was shared is inside the ciphertext.
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    document_bytes: Mapped[int] = mapped_column(Integer)
    wrapped_key: Mapped[str] = mapped_column(Text)
    details: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)


class SensitiveReportDocument(Base):
    __tablename__ = "sensitive_report_documents"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    report_id: Mapped[int] = mapped_column(ForeignKey("sensitive_reports.report_id", ondelete="CASCADE"), index=True)
    metadata_ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
    original: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)


class SystemMetric(Base):
    """Periodic system health snapshot (CPU, RAM, DB size).

    Raw 15-min samples are kept for 30 days.  A nightly job then aggregates each
    completed UTC day into a single row (aggregated=True) and deletes the raw
    rows.  Aggregated rows are purged after 1 year.
    """
    __tablename__ = "system_metrics"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), index=True)
    aggregated: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    cpu_percent: Mapped[float] = mapped_column(Float, nullable=False)
    ram_used_mb: Mapped[float] = mapped_column(Float, nullable=False)
    ram_total_mb: Mapped[float] = mapped_column(Float, nullable=False)
    db_size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    error_log_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    cache_l1_hits: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cache_l2_hits: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cache_misses: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cache_l2_key_count: Mapped[int | None] = mapped_column(Integer, nullable=True)


class TipAcceptance(Base):
    __tablename__ = "tip_acceptances"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    tip_type: Mapped[str] = mapped_column(String, nullable=False)
    savings_estimate: Mapped[float] = mapped_column(Float, nullable=False)
    accepted_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))
    __table_args__ = (
        UniqueConstraint('user_id', 'tip_type', name='uq_tip_acceptance_user_type'),
    )


class SystemSettings(Base):
    """Key-value store for shared operational state across all replicas.

    Rows used by the application:
      maintenance_active  – 'true' / 'false' (app-level maintenance toggle)
      payoff_sales_sized:loan_projection_v1 – JSON {done: [user ids],
                            complete: bool} for the one-time payoff-sale
                            re-size (routers/loans.py)
      master_key          – KEK-encrypted operational encryption master key
      master_key_version  – integer string, incremented on each key rotation
      rotation_snapshot   – JSON blob {uid: encrypted_key} written before rotation
                            for crash recovery; deleted on success or rollback
    """
    __tablename__ = "system_settings"

    key: Mapped[str] = mapped_column(String, primary_key=True)
    value: Mapped[str] = mapped_column(String, nullable=False)


class Invitation(Base):
    """An invitation from one user to another to view their financial data (read-only)."""
    __tablename__ = "invitations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    inviter_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    invitee_email: Mapped[str] = mapped_column(String, nullable=False)
    # HMAC verifiers, not the secrets themselves — see scaffold/invite_tokens.py.
    # A read of this table yields nothing redeemable.
    token: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    short_code: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    # The short code sealed under the server key, so the inviter can still be
    # shown it. The token has no equivalent: it is never displayed.
    short_code_sealed: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, nullable=False, default="pending")
    invitee_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    invitee_account_email: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    accepted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_viewed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_sent_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    notify_enabled: Mapped[int] = mapped_column(Integer, default=1, server_default="1")

    inviter: Mapped["User"] = relationship(foreign_keys=[inviter_id], back_populates="sent_invitations")
    invitee: Mapped["User | None"] = relationship(foreign_keys=[invitee_id], back_populates="received_invitations")

    __table_args__ = (
        UniqueConstraint('inviter_id', 'invitee_email', name='uq_invitation_inviter_email'),
    )


class InvitationOptOut(Base):
    """Email addresses that have opted out of receiving invitation emails."""
    __tablename__ = "invitation_opt_outs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    email: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))


class InviteSendEvent(Base):
    """One invitation email this user caused to be sent.

    Separate from `invitations` because an invitation row is not a record of a
    send. Revoking an invitation and inviting the same address again deletes
    the old row — the unique constraint on (inviter_id, invitee_email) leaves
    no choice — and with the row went the evidence of the email already sent,
    so the daily limit counted one send where eleven had gone out. Rows here
    are only ever appended, and pruned once they fall out of the window.
    """
    __tablename__ = "invite_send_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    sent_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False, index=True)


class InviteSendingBlock(Base):
    """Users blocked from sending new invitations (admin-managed)."""
    __tablename__ = "invite_sending_blocks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, unique=True, index=True)
    reason: Mapped[str] = mapped_column(String, nullable=True)
    blocked_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))


# ── Grant program templates + rates (editable by content admins in Phase 2) ──

class GrantTemplate(Base):
    """Pre-filled defaults for one (year, type) row in the company's grant schedule."""
    __tablename__ = "grant_templates"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    year: Mapped[int] = mapped_column(Integer, nullable=False)
    type: Mapped[str] = mapped_column(String, nullable=False)
    vest_start: Mapped[str] = mapped_column(String, nullable=False)       # YYYY-MM-DD
    periods: Mapped[int] = mapped_column(Integer, nullable=False)
    exercise_date: Mapped[str] = mapped_column(String, nullable=False)    # YYYY-MM-DD
    default_catch_up: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    show_dp_shares: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    # When the original purchase loan from this template is due (YYYY-MM-DD).
    # Purchase templates only. Subsequent refi changes live on loan_refinances.
    default_purchase_due_date: Mapped[str | None] = mapped_column(String, nullable=True)
    # When the tax loans generated from this template are due (YYYY-MM-DD). The
    # wizard generates tax loans whenever the user enters $0 cost basis, and falls
    # back to inheriting the purchase-loan due date for that year if this is null.
    default_tax_due_date: Mapped[str | None] = mapped_column(String, nullable=True)
    display_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default="1")
    notes: Mapped[str | None] = mapped_column(String, nullable=True)

    __table_args__ = (
        UniqueConstraint('year', 'type', name='uq_grant_template_year_type'),
    )


class BonusScheduleVariant(Base):
    """Alternate vesting schedules per (grant_year, grant_type) — e.g. 2020 Bonus A/B/C."""
    __tablename__ = "bonus_schedule_variants"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    grant_year: Mapped[int] = mapped_column(Integer, nullable=False)
    grant_type: Mapped[str] = mapped_column(String, nullable=False)
    variant_code: Mapped[str] = mapped_column(String, nullable=False)
    periods: Mapped[int] = mapped_column(Integer, nullable=False)
    label: Mapped[str] = mapped_column(String, nullable=False, default="")
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")

    __table_args__ = (
        UniqueConstraint('grant_year', 'grant_type', 'variant_code', name='uq_bonus_variant'),
    )


class LoanRate(Base):
    """Historical loan rate rows. loan_kind ∈ {interest, tax, purchase_original}.

      interest          — one row per year, grant_type is NULL
      tax               — one row per (grant_type, year)
      purchase_original — one row per year (original purchase-loan rate), grant_type is NULL.
                          Due date lives on GrantTemplate.default_purchase_due_date.
    """
    __tablename__ = "loan_rates"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    loan_kind: Mapped[str] = mapped_column(String, nullable=False)
    grant_type: Mapped[str | None] = mapped_column(String, nullable=True)
    year: Mapped[int] = mapped_column(Integer, nullable=False)
    rate: Mapped[float] = mapped_column(Float, nullable=False)

    __table_args__ = (
        UniqueConstraint('loan_kind', 'grant_type', 'year', name='uq_loan_rate'),
    )


class LoanRefinance(Base):
    """One entry in a loan refinance chain. chain_kind ∈ {purchase, tax}.

      purchase — grant_type is always 'Purchase'; grouped by grant_year
      tax      — grouped by (grant_year, grant_type); orig_loan_year identifies the
                 originating vest year of the tax loan being refinanced
    """
    __tablename__ = "loan_refinances"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    chain_kind: Mapped[str] = mapped_column(String, nullable=False)
    grant_year: Mapped[int] = mapped_column(Integer, nullable=False)
    grant_type: Mapped[str | None] = mapped_column(String, nullable=True)
    # For tax chains, the originating vest year of the tax loan.  Unused for purchase chains.
    orig_loan_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    order_idx: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    date: Mapped[str] = mapped_column(String, nullable=False)              # YYYY-MM-DD refi date
    rate: Mapped[float] = mapped_column(Float, nullable=False)
    loan_year: Mapped[int] = mapped_column(Integer, nullable=False)
    due_date: Mapped[str] = mapped_column(String, nullable=False)          # YYYY-MM-DD new due date after refi
    orig_due_date: Mapped[str | None] = mapped_column(String, nullable=True)  # tax only: prior due date before refi


class GrantProgramSettings(Base):
    """Singleton row (id=1) holding company-wide defaults for the equity grant program.

    Year ranges (price_years_start/end) are derived from grant_templates / loan_rates
    at read time. Loan due dates live on loan_rates / loan_refinances rows and are
    propagated via code (e.g. interest loans inherit their parent loan's due date).
    """
    __tablename__ = "grant_program_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    tax_fallback_federal: Mapped[float] = mapped_column(Float, nullable=False, default=0.37, server_default="0.37")
    tax_fallback_state: Mapped[float] = mapped_column(Float, nullable=False, default=0.0765, server_default="0.0765")
    # Company-wide down-payment policy (Epic: ≥ 10% of purchase, capped at $20k).
    dp_min_percent: Mapped[float] = mapped_column(Float, nullable=False, default=0.10, server_default="0.1")
    dp_min_cap: Mapped[float] = mapped_column(Float, nullable=False, default=20000.0, server_default="20000")
    flexible_payoff_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")


class TrialDailyStat(Base):
    """Anonymous daily counts for the no-account preview funnel.

    Integer counters per day and nothing else: no IP, no user agent, no
    per-visitor row or account linkage. These legacy request totals remain
    separate from the new, explicitly opted-in attempt cohorts.
    """
    __tablename__ = "trial_daily_stats"

    day: Mapped[date] = mapped_column(Date, primary_key=True)
    import_starts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    valid_uploads: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    source_checks_passed: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    format_rejections: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    processing_le_5s: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    processing_gt_5s: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    previews: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    save_clicked: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    signups_from_trial: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")


class OnboardingAttempt(Base):
    """24-hour attempt linkage only; no identity, financial data or document hash."""
    __tablename__ = 'onboarding_attempts'
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    entrypoint: Mapped[str] = mapped_column(String(8), nullable=False)
    flags: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    sequence: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    completed_sequence: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    eligible: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    checked: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    claim_digest: Mapped[str | None] = mapped_column(String(64), nullable=True)


class OnboardingDailyStat(Base):
    """Start-day cohorts of attempts, never counts of unique people."""
    __tablename__ = 'onboarding_daily_stats'
    day: Mapped[date] = mapped_column(Date, primary_key=True)
    entrypoint: Mapped[str] = mapped_column(String(8), primary_key=True)
    metric: Mapped[str] = mapped_column(String(40), primary_key=True)
    count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class ProductUsageDay(Base):
    __tablename__ = 'product_usage_days'

    user_id: Mapped[int] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    day: Mapped[date] = mapped_column(Date, primary_key=True, index=True)
    job: Mapped[str] = mapped_column(String(24), primary_key=True)


class ProductPublicUsageDay(Base):
    __tablename__ = 'product_public_usage_days'

    day: Mapped[date] = mapped_column(Date, primary_key=True)
    event: Mapped[str] = mapped_column(String(32), primary_key=True)
    count: Mapped[int] = mapped_column(Integer, nullable=False)
