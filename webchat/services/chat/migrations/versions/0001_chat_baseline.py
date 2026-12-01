"""Create the chat tables or adopt tables initialized by the original schema.sql."""

from alembic import op

revision = "0001_chat_baseline"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE IF NOT EXISTS chat.conversation_counter (
            conversation_id uuid PRIMARY KEY,
            last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq BETWEEN 0 AND 9007199254740991)
        )
    """)
    op.execute("""
        CREATE TABLE IF NOT EXISTS chat.attachments (
            id uuid PRIMARY KEY,
            conversation_id uuid NOT NULL,
            uploader_id uuid NOT NULL,
            object_key text NOT NULL UNIQUE,
            kind text NOT NULL CHECK (kind IN ('audio', 'file')),
            file_name text NOT NULL,
            media_type text NOT NULL,
            byte_size integer NOT NULL CHECK (byte_size > 0),
            duration_ms integer,
            expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
            CHECK ((kind = 'audio' AND duration_ms IS NOT NULL AND duration_ms BETWEEN 0 AND 300000)
                OR (kind = 'file' AND duration_ms IS NULL))
        )
    """)
    op.execute("""
        CREATE TABLE IF NOT EXISTS chat.messages (
            id uuid PRIMARY KEY,
            conversation_id uuid NOT NULL REFERENCES chat.conversation_counter,
            seq bigint NOT NULL,
            sender_id uuid NOT NULL,
            sender_username text NOT NULL,
            client_message_id uuid NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            content json NOT NULL,
            attachment_id uuid UNIQUE REFERENCES chat.attachments,
            UNIQUE (conversation_id, seq),
            UNIQUE (conversation_id, sender_id, client_message_id)
        )
    """)
    op.execute("""
        CREATE TABLE IF NOT EXISTS chat.outbox (
            position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            message_id uuid NOT NULL UNIQUE REFERENCES chat.messages,
            published_at timestamptz
        )
    """)
    op.execute("""
        CREATE INDEX IF NOT EXISTS outbox_pending ON chat.outbox (position) WHERE published_at IS NULL
    """)


def downgrade():
    for table in ("outbox", "messages", "attachments", "conversation_counter"):
        op.drop_table(table, schema="chat")
