"""Create identity_outbox table for transactional async events.

Revision ID: 0003_create_identity_outbox
Revises: 0002_create_refresh_tokens
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0003_create_identity_outbox"
down_revision: str | None = "0002_create_refresh_tokens"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("identity_outbox"):
        op.create_table(
            "identity_outbox",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("event_type", sa.String(length=64), nullable=False),
            sa.Column("aggregate_id", sa.String(length=64), nullable=False),
            sa.Column("payload_json", sa.Text(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index(
            "ix_identity_outbox_event_type",
            "identity_outbox",
            ["event_type"],
            unique=False,
        )
        op.create_index(
            "ix_identity_outbox_aggregate_id",
            "identity_outbox",
            ["aggregate_id"],
            unique=False,
        )
        op.create_index(
            "ix_identity_outbox_created_at",
            "identity_outbox",
            ["created_at"],
            unique=False,
        )
        op.create_index(
            "ix_identity_outbox_published_at",
            "identity_outbox",
            ["published_at"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if inspector.has_table("identity_outbox"):
        op.drop_index("ix_identity_outbox_published_at", table_name="identity_outbox")
        op.drop_index("ix_identity_outbox_created_at", table_name="identity_outbox")
        op.drop_index("ix_identity_outbox_aggregate_id", table_name="identity_outbox")
        op.drop_index("ix_identity_outbox_event_type", table_name="identity_outbox")
        op.drop_table("identity_outbox")
