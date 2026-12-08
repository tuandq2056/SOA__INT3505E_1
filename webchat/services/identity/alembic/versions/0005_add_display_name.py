"""Add nullable display_name column to users table and backfill from username."""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0005_add_display_name"
down_revision: str | None = "0004_create_google_oauth"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    columns = {col["name"] for col in inspector.get_columns("users")}
    if "display_name" not in columns:
        op.add_column(
            "users",
            sa.Column("display_name", sa.String(length=64), nullable=True),
        )
    op.execute(sa.text("UPDATE users SET display_name = username WHERE display_name IS NULL"))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    columns = {col["name"] for col in inspector.get_columns("users")}
    if "display_name" in columns:
        op.drop_column("users", "display_name")
