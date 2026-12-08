"""Cache voice message transcripts, including empty recordings."""

import sqlalchemy as sa
from alembic import op

revision = "0006_voice_transcripts"
down_revision = "0005_conversation_visits"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("attachments", sa.Column("transcript", sa.Text()), schema="chat")


def downgrade():
    op.drop_column("attachments", "transcript", schema="chat")
