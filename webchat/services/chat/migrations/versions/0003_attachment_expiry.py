"""Track unfinished object writes and index the pending attachment scan."""

import sqlalchemy as sa
from alembic import op

revision = "0003_attachment_expiry"
down_revision = "0002_read_markers"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("attachments", sa.Column("upload_complete", sa.Boolean(), nullable=False,
                                           server_default=sa.true()), schema="chat")
    op.execute("UPDATE chat.attachments SET upload_complete=false WHERE expires_at='-infinity'")
    op.execute("""UPDATE chat.attachments a SET expires_at='infinity'
                  FROM chat.messages m WHERE m.attachment_id=a.id""")
    op.create_index("attachments_expiry", "attachments", ["expires_at"], schema="chat")


def downgrade():
    op.execute("UPDATE chat.attachments SET expires_at='-infinity' WHERE NOT upload_complete")
    op.drop_index("attachments_expiry", table_name="attachments", schema="chat")
    op.drop_column("attachments", "upload_complete", schema="chat")
