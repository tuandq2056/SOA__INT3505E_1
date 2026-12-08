from datetime import datetime
from uuid import UUID

import sqlalchemy as sa
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    metadata = sa.MetaData(schema="chat")


class ConversationCounter(Base):
    __tablename__ = "conversation_counter"
    __table_args__ = (sa.CheckConstraint("last_seq BETWEEN 0 AND 9007199254740991"),)

    conversation_id: Mapped[UUID] = mapped_column(primary_key=True)
    last_seq: Mapped[int] = mapped_column(sa.BigInteger, server_default=sa.text("0"))


class ReadMarker(Base):
    __tablename__ = "read_markers"
    __table_args__ = (sa.CheckConstraint("last_read_seq BETWEEN 0 AND 9007199254740991"),)

    conversation_id: Mapped[UUID] = mapped_column(sa.ForeignKey("chat.conversation_counter.conversation_id"),
                                                  primary_key=True)
    user_id: Mapped[UUID] = mapped_column(primary_key=True)
    last_read_seq: Mapped[int] = mapped_column(sa.BigInteger)


class ConversationVisit(Base):
    __tablename__ = "conversation_visits"
    __table_args__ = (
        sa.UniqueConstraint("conversation_id", "user_id", "visit_id"),
        sa.Index("conversation_visits_latest", "conversation_id", "user_id", "position"),
    )

    position: Mapped[int] = mapped_column(sa.BigInteger, sa.Identity(always=True), primary_key=True)
    conversation_id: Mapped[UUID] = mapped_column(sa.ForeignKey("chat.conversation_counter.conversation_id"))
    user_id: Mapped[UUID]
    visit_id: Mapped[UUID]
    last_read_seq: Mapped[int] = mapped_column(sa.BigInteger)
    latest_seq: Mapped[int] = mapped_column(sa.BigInteger)
    unread_text_count: Mapped[int] = mapped_column(sa.BigInteger)


class Attachment(Base):
    __tablename__ = "attachments"
    __table_args__ = (
        sa.Index("attachments_expiry", "expires_at"),
        sa.CheckConstraint("kind IN ('audio', 'file')"),
        sa.CheckConstraint("byte_size > 0"),
        sa.CheckConstraint("(kind = 'audio' AND duration_ms IS NOT NULL AND duration_ms BETWEEN 0 AND 300000)"
                           " OR (kind = 'file' AND duration_ms IS NULL)"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True)
    conversation_id: Mapped[UUID]
    uploader_id: Mapped[UUID]
    object_key: Mapped[str] = mapped_column(sa.Text, unique=True)
    kind: Mapped[str] = mapped_column(sa.Text)
    file_name: Mapped[str] = mapped_column(sa.Text)
    media_type: Mapped[str] = mapped_column(sa.Text)
    byte_size: Mapped[int]
    duration_ms: Mapped[int | None]
    transcript: Mapped[str | None] = mapped_column(sa.Text)
    upload_complete: Mapped[bool] = mapped_column(server_default=sa.true())
    expires_at: Mapped[datetime] = mapped_column(sa.DateTime(timezone=True),
                                                server_default=sa.text("now() + interval '24 hours'"))


class Message(Base):
    __tablename__ = "messages"
    __table_args__ = (
        sa.Index("messages_summary_time", "conversation_id", "created_at", "seq",
                 postgresql_where=sa.text(
                     "content->>'type' = 'text' OR (content->>'type' = 'audio' AND attachment_id IS NOT NULL)")),
        sa.UniqueConstraint("conversation_id", "seq"),
        sa.UniqueConstraint("conversation_id", "sender_id", "client_message_id"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True)
    conversation_id: Mapped[UUID] = mapped_column(sa.ForeignKey("chat.conversation_counter.conversation_id"))
    seq: Mapped[int] = mapped_column(sa.BigInteger)
    sender_id: Mapped[UUID]
    sender_username: Mapped[str] = mapped_column(sa.Text)
    client_message_id: Mapped[UUID]
    created_at: Mapped[datetime] = mapped_column(sa.DateTime(timezone=True), server_default=sa.func.clock_timestamp())
    content: Mapped[dict] = mapped_column(sa.JSON)
    attachment_id: Mapped[UUID | None] = mapped_column(sa.ForeignKey("chat.attachments.id"), unique=True)


class Outbox(Base):
    __tablename__ = "outbox"
    __table_args__ = (sa.Index("outbox_pending", "position", postgresql_where=sa.text("published_at IS NULL")),)

    position: Mapped[int] = mapped_column(sa.BigInteger, sa.Identity(always=True), primary_key=True)
    message_id: Mapped[UUID] = mapped_column(sa.ForeignKey("chat.messages.id"), unique=True)
    published_at: Mapped[datetime | None] = mapped_column(sa.DateTime(timezone=True))
