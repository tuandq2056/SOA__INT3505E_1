"""Preserve unread bounds when a conversation is opened."""

import sqlalchemy as sa
from alembic import op

revision = "0005_conversation_visits"
down_revision = "0004_messages_text_time"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("conversation_visits",
        sa.Column("position", sa.BigInteger(), sa.Identity(always=True), primary_key=True),
        sa.Column("conversation_id", sa.Uuid(), sa.ForeignKey("chat.conversation_counter.conversation_id"), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("visit_id", sa.Uuid(), nullable=False),
        sa.Column("last_read_seq", sa.BigInteger(), nullable=False),
        sa.Column("latest_seq", sa.BigInteger(), nullable=False),
        sa.Column("unread_text_count", sa.BigInteger(), nullable=False),
        sa.UniqueConstraint("conversation_id", "user_id", "visit_id"), schema="chat")
    op.create_index("conversation_visits_latest", "conversation_visits",
                    ["conversation_id", "user_id", "position"], schema="chat")


def downgrade():
    op.drop_table("conversation_visits", schema="chat")
