"""Track a user's read position in each conversation."""

from alembic import op
import sqlalchemy as sa

revision = "0002_read_markers"
down_revision = "0001_chat_baseline"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "read_markers",
        sa.Column("conversation_id", sa.Uuid(), sa.ForeignKey("chat.conversation_counter.conversation_id"),
                  primary_key=True),
        sa.Column("user_id", sa.Uuid(), primary_key=True),
        sa.Column("last_read_seq", sa.BigInteger(), nullable=False),
        sa.CheckConstraint("last_read_seq BETWEEN 0 AND 9007199254740991"),
        schema="chat",
    )


def downgrade():
    op.drop_table("read_markers", schema="chat")
