"""Index text messages by conversation and send time for range summaries."""

import sqlalchemy as sa
from alembic import op

revision = "0004_messages_text_time"
down_revision = "0003_attachment_expiry"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index("messages_text_time", "messages", ["conversation_id", "created_at", "seq"],
                    schema="chat", postgresql_where=sa.text("content->>'type' = 'text'"))


def downgrade():
    op.drop_index("messages_text_time", table_name="messages", schema="chat")
