"""Index both types of summary sources by conversation and send time."""

import sqlalchemy as sa
from alembic import op

revision = "0007_summary_time_index"
down_revision = "0006_voice_transcripts"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index("messages_summary_time", "messages", ["conversation_id", "created_at", "seq"],
                    schema="chat", postgresql_where=sa.text(
                        "content->>'type' = 'text' OR (content->>'type' = 'audio' AND attachment_id IS NOT NULL)"))
    op.drop_index("messages_text_time", table_name="messages", schema="chat")


def downgrade():
    op.create_index("messages_text_time", "messages", ["conversation_id", "created_at", "seq"],
                    schema="chat", postgresql_where=sa.text("content->>'type' = 'text'"))
    op.drop_index("messages_summary_time", table_name="messages", schema="chat")
