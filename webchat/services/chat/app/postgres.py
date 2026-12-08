import asyncio
import json
import logging
from datetime import timezone
from pathlib import Path
from unicodedata import normalize
from uuid import uuid4

import asyncpg

from .domain import ChatError, Media, Send, User


READ_STATE_SQL = """
    SELECT marker.last_read_seq,
           COALESCE((SELECT last_seq FROM chat.conversation_counter WHERE conversation_id = $1), 0) AS latest_seq,
           (SELECT count(*) FROM chat.messages
            WHERE conversation_id = $1 AND seq > marker.last_read_seq
              AND sender_id <> $2 AND content->>'type' = 'text') AS unread_text_count
    FROM (SELECT COALESCE((SELECT last_read_seq FROM chat.read_markers
                           WHERE conversation_id = $1 AND user_id = $2), 0) AS last_read_seq) AS marker
"""

SUMMARY_ELIGIBLE = "(content->>'type' = 'text' OR (content->>'type' = 'audio' AND attachment_id IS NOT NULL))"


def utc(value):
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def summary_messages(newest_first):
    return [{"seq": row["seq"], "username": row["sender_username"],
             "sent_at": utc(row["created_at"]), "text": row["text"],
             **({"audio_id": row["attachment_id"]} if row["attachment_id"] else {})}
            for row in reversed(newest_first)]


def search_text(value):
    return normalize("NFC", normalize("NFC", value).casefold())


def message(row, *, content=None):
    return {"id": str(row["id"]), "conversation_id": str(row["conversation_id"]), "seq": row["seq"],
            "sender": {"id": str(row["sender_id"]), "username": row["sender_username"]},
            "client_message_id": str(row["client_message_id"]), "created_at": utc(row["created_at"]),
            "content": json.loads(row["content"]) if content is None else content}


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

    async def message_page(self, room, limit, before_seq, after_seq, through_seq):
        query = "SELECT * FROM chat.messages WHERE conversation_id = $1"
        args = [room, limit + 1]
        if after_seq is not None:
            query += " AND seq > $3"
            args.append(after_seq)
            if through_seq is not None:
                query += " AND seq <= $4"
                args.append(through_seq)
            query += " ORDER BY seq ASC"
        else:
            if before_seq is not None:
                query += " AND seq < $3"
                args.append(before_seq)
            query += " ORDER BY seq DESC"
        rows = await self.pool.fetch(query + " LIMIT $2", *args)
        return {"items": [message(row) for row in rows[:limit]], "has_more": len(rows) > limit}

    async def search_messages(self, room, q, limit, before_seq):
        needle = search_text(q)
        query = """SELECT * FROM chat.messages
                   WHERE conversation_id=$1 AND attachment_id IS NULL"""
        args = [room]
        if before_seq is not None:
            query += " AND seq < $2"
            args.append(before_seq)
        items = []
        # Stream in index order. Stop as soon as one further match proves there is another page.
        async with self.pool.acquire() as db, db.transaction(readonly=True):
            async for row in db.cursor(query + " ORDER BY seq DESC", *args):
                content = json.loads(row["content"])
                if content["type"] != "text" or needle not in search_text(content["text"]):
                    continue
                if len(items) == limit:
                    return {"items": items, "has_more": True}
                items.append(message(row, content=content))
        return {"items": items, "has_more": False}

    async def read_state(self, room, user_id):
        return dict(await self.pool.fetchrow(READ_STATE_SQL, room, user_id))

    async def peer_read_receipt(self, room, user_id):
        val = await self.pool.fetchval(
            """SELECT COALESCE(MAX(last_read_seq), 0)
               FROM chat.read_markers
               WHERE conversation_id = $1 AND user_id <> $2""",
            room,
            user_id,
        )
        return {"peer_last_read_seq": int(val or 0)}

    async def open_conversation(self, room, user_id, visit_id):
        async with self.pool.acquire() as db, db.transaction():
            await db.execute("""INSERT INTO chat.conversation_counter (conversation_id) VALUES ($1)
                                ON CONFLICT DO NOTHING""", room)
            await db.execute("""INSERT INTO chat.read_markers (conversation_id, user_id, last_read_seq)
                                VALUES ($1, $2, 0) ON CONFLICT DO NOTHING""", room, user_id)
            await db.fetchval("""SELECT last_read_seq FROM chat.read_markers
                                 WHERE conversation_id=$1 AND user_id=$2 FOR UPDATE""", room, user_id)
            before = await db.fetchrow("""SELECT last_read_seq, latest_seq, unread_text_count FROM chat.conversation_visits
                                         WHERE conversation_id=$1 AND user_id=$2 AND visit_id=$3""",
                                      room, user_id, visit_id)
            if before is None:
                before = await db.fetchrow(READ_STATE_SQL, room, user_id)
                await db.execute("""INSERT INTO chat.conversation_visits
                    (conversation_id, user_id, visit_id, last_read_seq, latest_seq, unread_text_count)
                    VALUES ($1,$2,$3,$4,$5,$6)""",
                    room, user_id, visit_id, before["last_read_seq"], before["latest_seq"], before["unread_text_count"])
                await db.execute("""UPDATE chat.read_markers SET last_read_seq=$3
                                    WHERE conversation_id=$1 AND user_id=$2""", room, user_id, before["latest_seq"])
            current = await db.fetchrow(READ_STATE_SQL, room, user_id)
            voices = await db.fetchval("""SELECT count(*) FROM chat.messages
                WHERE conversation_id=$1 AND sender_id<>$2 AND seq>$3 AND seq<=$4
                  AND content->>'type'='audio' AND attachment_id IS NOT NULL""",
                room, user_id, before["last_read_seq"], before["latest_seq"])
            return {**current, "opened_unread_count": before["unread_text_count"] + voices}

    async def unread_summary_source(self, room, user_id, visit_id=None):
        async with self.pool.acquire() as db, db.transaction(isolation="repeatable_read", readonly=True):
            state = await db.fetchrow("""
                SELECT last_read_seq, latest_seq, unread_text_count FROM chat.conversation_visits
                WHERE conversation_id=$1 AND user_id=$2 AND ($3::uuid IS NULL OR visit_id=$3)
                ORDER BY position DESC LIMIT 1""", room, user_id, visit_id)
            if state is None:
                if visit_id is not None:
                    raise ChatError("NOT_FOUND", 404, "Conversation visit not found.")
                state = await db.fetchrow(READ_STATE_SQL, room, user_id)
            rows = await db.fetch(f"""
                SELECT seq, sender_username, created_at, content->>'text' AS text, attachment_id,
                       count(*) OVER () AS total
                FROM chat.messages
                WHERE conversation_id = $1 AND sender_id <> $2 AND {SUMMARY_ELIGIBLE}
                  AND seq > $3 AND seq <= $4
                ORDER BY seq DESC LIMIT 100
            """, room, user_id, state["last_read_seq"], state["latest_seq"])
        return {**state, "source_total": rows[0]["total"] if rows else 0}, summary_messages(rows)

    async def range_summary_source(self, room, start_at, end_before, limit):
        rows = await self.pool.fetch(f"""
            WITH eligible AS NOT MATERIALIZED (
                SELECT seq, sender_username, created_at, content->>'text' AS text, attachment_id
                FROM chat.messages
                WHERE conversation_id = $1 AND {SUMMARY_ELIGIBLE}
                  AND created_at >= $2 AND created_at < $3
            )
            SELECT eligible.*, (SELECT count(*) FROM eligible) AS total
            FROM eligible ORDER BY created_at DESC, seq DESC LIMIT $4
        """, room, start_at, end_before, limit)
        return (rows[0]["total"] if rows else 0), summary_messages(rows)

    async def advance_read_state(self, room, user_id, through_seq):
        # Zero is already covered by every marker, including the default in an empty room.
        if through_seq == 0:
            return await self.read_state(room, user_id)
        async with self.pool.acquire() as db, db.transaction():
            updated = await db.fetchval("""
                INSERT INTO chat.read_markers AS marker (conversation_id, user_id, last_read_seq)
                SELECT conversation_id, $2, $3::bigint FROM chat.conversation_counter
                WHERE conversation_id = $1 AND last_seq >= $3
                ON CONFLICT (conversation_id, user_id) DO UPDATE
                    SET last_read_seq = GREATEST(marker.last_read_seq, EXCLUDED.last_read_seq)
                RETURNING last_read_seq
            """, room, user_id, through_seq)
            if updated is None:
                raise ChatError("READ_AHEAD", 422, "through_seq exceeds latest_seq.")
            return dict(await db.fetchrow(READ_STATE_SQL, room, user_id))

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
                                           WHERE id=$1 AND conversation_id=$2 AND uploader_id=$3
                                             AND upload_complete FOR UPDATE""",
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
                await db.execute("UPDATE chat.attachments SET expires_at='infinity' WHERE id=$1", attachment_id)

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
    from alembic import command
    from alembic.config import Config

    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    await asyncio.to_thread(command.upgrade, config, "head")


if __name__ == "__main__":
    asyncio.run(migrate())
