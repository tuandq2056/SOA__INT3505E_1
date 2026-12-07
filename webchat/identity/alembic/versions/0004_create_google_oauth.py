"""Create oauth_flows and oauth_identities tables for Google OAuth 2.0.

Revision ID: 0004_create_google_oauth
Revises: 0003_create_identity_outbox
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0004_create_google_oauth"
down_revision: str | None = "0003_create_identity_outbox"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("oauth_flows"):
        op.create_table(
            "oauth_flows",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("state_hash", sa.String(length=64), nullable=False),
            sa.Column("code_verifier", sa.String(length=128), nullable=False),
            sa.Column("nonce", sa.String(length=128), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_oauth_flows_state_hash", "oauth_flows", ["state_hash"], unique=True)

    if not inspector.has_table("oauth_identities"):
        op.create_table(
            "oauth_identities",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("provider", sa.String(length=32), nullable=False),
            sa.Column("provider_user_id", sa.String(length=255), nullable=False),
            sa.Column("user_id", sa.String(length=36), nullable=False),
            sa.Column("email", sa.String(length=320), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("provider", "provider_user_id", name="uq_oauth_provider_subject"),
        )
        op.create_index(
            "ix_oauth_identities_user_id",
            "oauth_identities",
            ["user_id"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if inspector.has_table("oauth_identities"):
        op.drop_index("ix_oauth_identities_user_id", table_name="oauth_identities")
        op.drop_table("oauth_identities")
    if inspector.has_table("oauth_flows"):
        op.drop_index("ix_oauth_flows_state_hash", table_name="oauth_flows")
        op.drop_table("oauth_flows")
