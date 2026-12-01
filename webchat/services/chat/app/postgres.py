import asyncio
import json
import logging
import os
from datetime import timezone
from pathlib import Path
from uuid import uuid4

import asyncpg

from .domain import ChatError, Media, Send, User


def utc(value):
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def message(row):
    return {"id": str(row["id"]), "conversation_id": str(row["conversation_id"]), "seq": row["seq"],
            "sender": {"id": str(row["sender_id"]), "username": row["sender_username"]},
            "client_message_id": str(row["client_message_id"]), "created_at": utc(row["created_at"]),
            "content": json.loads(row["content"])}


def attachment(row):
    data = {key: row[key] for key in ("kind", "file_name", "media_type", "byte_size")}
    data["id"] = str(row["id"])
    if row["duration_ms"] is not None:
        data["duration_ms"] = row["duration_ms"]
    return data


class Postgres:
    def __init__(self, pool):
        self.pool = pool

    async def latest(self, room):
        return await self.pool.fetchval("SELECT last_seq FROM chat.conversation_counter WHERE conversation_id=$1", room) or 0

    async def save(self, user: User, command: Send):
        room = command.conversation_id
        async with self.pool.acquire() as db, db.transaction(isolation="read_committed"):
            await db.execute("""INSERT INTO chat.conversation_counter(conversation_id) VALUES ($1)
                                ON CONFLICT DO NOTHING""", room)
            # Serialize new sends and retries before deciding whether to allocate a sequence.
            await db.fetchval("SELECT last_seq FROM chat.conversation_counter WHERE conversation_id=$1 FOR UPDATE", room)
            prior = await db.fetchrow("""SELECT * FROM chat.messages WHERE conversation_id=$1
                                         AND sender_id=$2 AND client_message_id=$3""", room, user.id, command.client_message_id)
            content = command.content.model_dump(mode="json")
            attachment_id = None
            if prior:
                saved = message(prior)
                original = saved["content"]
                if prior["attachment_id"]:
                    original = {"type": original["type"], "attachment_id": str(prior["attachment_id"])}
                if original != content:
                    raise ChatError("CLIENT_MESSAGE_ID_CONFLICT", 409, "This message key already has different content.")
                return saved, True

            if isinstance(command.content, Media):
                attachment_id = command.content.attachment_id
                row = await db.fetchrow("""SELECT *, expires_at <= clock_timestamp() AS expired FROM chat.attachments
                                           WHERE id=$1 AND conversation_id=$2 AND uploader_id=$3 FOR UPDATE""",
                                        attachment_id, room, user.id)
                if row is None:
                    raise ChatError("ATTACHMENT_NOT_FOUND", 404, "Attachment not found.")
                if await db.fetchval("SELECT 1 FROM chat.messages WHERE attachment_id=$1", attachment_id):
                    raise ChatError("ATTACHMENT_IN_USE", 409, "Attachment already belongs to a message.")
                if row["expired"]:
                    raise ChatError("ATTACHMENT_NOT_FOUND", 404, "Pending attachment expired.")
                if row["kind"] != command.content.type:
                    raise ChatError("ATTACHMENT_KIND_MISMATCH", 422, "Attachment kind differs from message type.")
                content = {"type": row["kind"], "attachment": attachment(row)}

            seq = await db.fetchval("""UPDATE chat.conversation_counter SET last_seq=last_seq+1
                                       WHERE conversation_id=$1 RETURNING last_seq""", room)
            row = await db.fetchrow("""INSERT INTO chat.messages
                (id, conversation_id, seq, sender_id, sender_username, client_message_id, content, attachment_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *""",
                uuid4(), room, seq, user.id, user.username, command.client_message_id, json.dumps(content), attachment_id)
            await db.execute("INSERT INTO chat.outbox(message_id) VALUES ($1)", row["id"])
        return message(row), False

    async def dispatch(self, publish):
        async with self.pool.acquire() as db, db.transaction():
            rows = await db.fetch("""SELECT m.* FROM chat.outbox o JOIN chat.messages m ON m.id=o.message_id
                                     WHERE o.published_at IS NULL ORDER BY o.position LIMIT 100 FOR UPDATE OF o""")
            for row in rows:
                await publish(row["conversation_id"], {"type": "message.created", "message": message(row)})
            if rows:
                await db.execute("UPDATE chat.outbox SET published_at=now() WHERE message_id=ANY($1::uuid[])",
                                 [row["id"] for row in rows])
        return len(rows)


async def relay(store, publish, wake):
    while True:
        wake.clear()
        try:
            if await store.dispatch(publish) == 100:
                continue
        except (asyncpg.PostgresError, OSError, TimeoutError):
            logging.getLogger(__name__).exception("Outbox delivery interrupted")
        try:
            await asyncio.wait_for(wake.wait(), timeout=0.5)
        except TimeoutError:
            pass


async def migrate():
    db = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        async with db.transaction():
            await db.execute(Path(__file__).with_name("schema.sql").read_text())
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(migrate())
