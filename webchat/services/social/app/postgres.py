import asyncio
import json
import os
import uuid
from datetime import timezone

import asyncpg

from .domain import sort_pair


def to_utc_text(value):
    text = value.astimezone(timezone.utc).isoformat()
    return text.replace("+00:00", "Z")


def friend_request_to_json(row):
    return {
        "id": str(row["id"]),
        "sender": {"id": str(row["sender_id"]), "username": row["sender_name"]},
        "recipient": {"id": str(row["recipient_id"]), "username": row["recipient_name"]},
        "status": row["status"],
        "created_at": to_utc_text(row["created_at"]),
    }


def conversation_to_json(row):
    if row["type"] == "direct":
        return {
            "id": str(row["id"]),
            "type": "direct",
            "peer": {"id": str(row["peer_id"]), "username": row["peer_name"]},
            "created_at": to_utc_text(row["created_at"]),
        }
    return {
        "id": str(row["id"]),
        "type": "group",
        "name": row["name"],
        "created_by": {"id": str(row["created_by"]), "username": row["creator_name"]},
        "member_count": row["member_count"],
        "created_at": to_utc_text(row["created_at"]),
    }


SELECT_FRIEND_REQUEST = """
    SELECT r.id, r.status, r.created_at,
           r.sender_id, sender.username AS sender_name,
           r.recipient_id, recipient.username AS recipient_name
    FROM social.friend_requests r
    JOIN social.users sender ON sender.id = r.sender_id
    JOIN social.users recipient ON recipient.id = r.recipient_id
"""

# Các hội thoại mà $1 là thành viên; chat riêng thì kèm thêm người còn lại (peer).
SELECT_CONVERSATION = """
    SELECT c.id, c.type, c.name, c.created_by, c.created_at,
           creator.username AS creator_name,
           peer.id AS peer_id, peer.username AS peer_name,
           (SELECT count(*) FROM social.conversation_members all_members
            WHERE all_members.conversation_id = c.id) AS member_count
    FROM social.conversations c
    JOIN social.conversation_members my_membership
      ON my_membership.conversation_id = c.id AND my_membership.user_id = $1
    JOIN social.users creator ON creator.id = c.created_by
    LEFT JOIN social.conversation_members peer_membership
      ON peer_membership.conversation_id = c.id AND peer_membership.user_id <> $1 AND c.type = 'direct'
    LEFT JOIN social.users peer ON peer.id = peer_membership.user_id
"""

SELECT_FRIENDS = """
    SELECT u.id, u.username
    FROM social.users u
    WHERE u.id IN (
        SELECT user_high FROM social.friendships WHERE user_low = $1
        UNION ALL
        SELECT user_low FROM social.friendships WHERE user_high = $1
    )
"""

SELECT_MEMBERS = """
    SELECT u.id, u.username
    FROM social.conversation_members m
    JOIN social.users u ON u.id = m.user_id
    WHERE m.conversation_id = $1
"""


class Postgres:
    def __init__(self, pool):
        self.pool = pool

    async def save_user(self, user):
        await self.pool.execute(
            """
            INSERT INTO social.users (id, username)
            VALUES ($1, $2)
            ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username
            """,
            user.id,
            user.username,
        )

    async def are_friends(self, user_a, user_b):
        low, high = sort_pair(user_a, user_b)
        row = await self.pool.fetchrow(
            "SELECT 1 FROM social.friendships WHERE user_low = $1 AND user_high = $2",
            low,
            high,
        )
        return row is not None

    async def insert_friend_request(self, sender_id, recipient_id):
        low, high = sort_pair(sender_id, recipient_id)
        new_id = await self.pool.fetchval(
            """
            INSERT INTO social.friend_requests (id, sender_id, recipient_id, user_low, user_high)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT DO NOTHING
            RETURNING id
            """,
            uuid.uuid4(),
            sender_id,
            recipient_id,
            low,
            high,
        )
        return new_id

    async def get_friend_request(self, request_id):
        row = await self.pool.fetchrow(SELECT_FRIEND_REQUEST + " WHERE r.id = $1", request_id)
        if row is None:
            return None
        return friend_request_to_json(row)

    async def get_pending_request(self, user_a, user_b):
        low, high = sort_pair(user_a, user_b)
        row = await self.pool.fetchrow(
            SELECT_FRIEND_REQUEST + " WHERE r.user_low = $1 AND r.user_high = $2 AND r.status = 'pending'",
            low,
            high,
        )
        if row is None:
            return None
        return friend_request_to_json(row)

    async def list_friend_requests(self, user_id, direction, status, row_count, after_time, after_id):
        if direction == "incoming":
            where = " WHERE r.recipient_id = $1 AND r.status = $2"
        else:
            where = " WHERE r.sender_id = $1 AND r.status = $2"
        order = " ORDER BY r.created_at DESC, r.id DESC LIMIT $3"

        if after_time is None:
            rows = await self.pool.fetch(
                SELECT_FRIEND_REQUEST + where + order,
                user_id,
                status,
                row_count,
            )
        else:
            after = " AND (r.created_at < $4 OR (r.created_at = $4 AND r.id < $5))"
            rows = await self.pool.fetch(
                SELECT_FRIEND_REQUEST + where + after + order,
                user_id,
                status,
                row_count,
                after_time,
                after_id,
            )
        return rows

    async def lock_friend_request(self, db, request_id):
        row = await db.fetchrow(
            "SELECT sender_id, recipient_id, status FROM social.friend_requests WHERE id = $1 FOR UPDATE",
            request_id,
        )
        return row

    async def set_request_status(self, db, request_id, status):
        await db.execute(
            "UPDATE social.friend_requests SET status = $2, decided_at = now() WHERE id = $1",
            request_id,
            status,
        )

    async def lock_friendship(self, db, user_a, user_b):
        low, high = sort_pair(user_a, user_b)
        row = await db.fetchrow(
            "SELECT 1 FROM social.friendships WHERE user_low = $1 AND user_high = $2 FOR UPDATE",
            low,
            high,
        )
        return row is not None

    async def find_direct_conversation(self, db, user_a, user_b):
        low, high = sort_pair(user_a, user_b)
        conversation_id = await db.fetchval(
            "SELECT conversation_id FROM social.direct_conversations WHERE user_low = $1 AND user_high = $2",
            low,
            high,
        )
        return conversation_id

    async def create_direct_conversation(self, db, creator_id, friend_id):
        conversation_id = uuid.uuid4()
        low, high = sort_pair(creator_id, friend_id)

        await db.execute(
            "INSERT INTO social.conversations (id, type, created_by) VALUES ($1, 'direct', $2)",
            conversation_id,
            creator_id,
        )
        await db.execute(
            "INSERT INTO social.direct_conversations (conversation_id, user_low, user_high) VALUES ($1, $2, $3)",
            conversation_id,
            low,
            high,
        )
        await db.execute(
            "INSERT INTO social.conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)",
            conversation_id,
            creator_id,
            friend_id,
        )
        return conversation_id

    async def get_type_if_member(self, conversation_id, member_id):
        conversation_type = await self.pool.fetchval(
            """
            SELECT c.type
            FROM social.conversations c
            JOIN social.conversation_members m ON m.conversation_id = c.id
            WHERE c.id = $1 AND m.user_id = $2
            """,
            conversation_id,
            member_id,
        )
        return conversation_type

    async def get_direct_chat_people(self, conversation_id):
        row = await self.pool.fetchrow(
            "SELECT user_low, user_high FROM social.direct_conversations WHERE conversation_id = $1",
            conversation_id,
        )
        return row["user_low"], row["user_high"]

    async def list_friends(self, user_id, row_count, after_name, after_id):
        order = " ORDER BY u.username, u.id LIMIT $2"

        if after_name is None:
            rows = await self.pool.fetch(
                SELECT_FRIENDS + order,
                user_id,
                row_count,
            )
        else:
            after = " AND (u.username > $3 OR (u.username = $3 AND u.id > $4))"
            rows = await self.pool.fetch(
                SELECT_FRIENDS + after + order,
                user_id,
                row_count,
                after_name,
                after_id,
            )
        return rows

    async def remove_friendship(self, user_a, user_b):
        low, high = sort_pair(user_a, user_b)
        await self.pool.execute(
            "DELETE FROM social.friendships WHERE user_low = $1 AND user_high = $2",
            low,
            high,
        )

    async def add_friendship(self, db, user_a, user_b):
        low, high = sort_pair(user_a, user_b)
        await db.execute(
            "INSERT INTO social.friendships (user_low, user_high) VALUES ($1, $2) ON CONFLICT DO NOTHING",
            low,
            high,
        )

    async def lock_friends_among(self, db, user_id, member_ids):
        # Người kia có thể nằm ở user_low hoặc user_high nên phải xét cả hai cột.
        rows = await db.fetch(
            """
            SELECT 1 FROM social.friendships
            WHERE (user_low = $1 AND user_high = ANY($2))
               OR (user_high = $1 AND user_low = ANY($2))
            FOR UPDATE
            """,
            user_id,
            member_ids,
        )
        return len(rows)

    async def create_group_conversation(self, db, creator_id, name, member_ids):
        conversation_id = uuid.uuid4()
        await db.execute(
            "INSERT INTO social.conversations (id, type, name, created_by) VALUES ($1, 'group', $2, $3)",
            conversation_id,
            name,
            creator_id,
        )

        member_rows = [(conversation_id, creator_id)]
        for member_id in member_ids:
            member_rows.append((conversation_id, member_id))
        await db.executemany(
            "INSERT INTO social.conversation_members (conversation_id, user_id) VALUES ($1, $2)",
            member_rows,
        )
        return conversation_id

    async def lock_group_for_member_add(self, db, conversation_id, caller_id):
        row = await db.fetchrow(
            "SELECT type FROM social.conversations WHERE id = $1 FOR UPDATE",
            conversation_id,
        )
        if row is None:
            return None
        member_rows = await db.fetch(
            "SELECT user_id FROM social.conversation_members WHERE conversation_id = $1 FOR UPDATE",
            conversation_id,
        )
        existing_ids = {item["user_id"] for item in member_rows}
        if caller_id not in existing_ids:
            return None
        return row["type"], existing_ids

    async def add_group_members(self, db, conversation_id, member_ids):
        await db.executemany(
            """
            INSERT INTO social.conversation_members (conversation_id, user_id)
            VALUES ($1, $2)
            ON CONFLICT DO NOTHING
            """,
            [(conversation_id, member_id) for member_id in member_ids],
        )

    async def delete_expired_keys(self, db, user_id):
        await db.execute(
            """
            DELETE FROM social.idempotency_keys
            WHERE user_id = $1 AND created_at < now() - interval '24 hours'
            """,
            user_id,
        )

    async def claim_idempotency_key(self, db, user_id, key, request_hash):
        # response tạm là {}, tạo nhóm xong mới lưu kết quả thật.
        inserted_key = await db.fetchval(
            """
            INSERT INTO social.idempotency_keys (user_id, key, request_hash, response)
            VALUES ($1, $2, $3, '{}')
            ON CONFLICT DO NOTHING
            RETURNING key
            """,
            user_id,
            key,
            request_hash,
        )
        return inserted_key is not None

    async def get_idempotency_key(self, db, user_id, key):
        row = await db.fetchrow(
            "SELECT request_hash, response FROM social.idempotency_keys WHERE user_id = $1 AND key = $2",
            user_id,
            key,
        )
        saved_response = json.loads(row["response"])
        return {"request_hash": row["request_hash"], "response": saved_response}

    async def save_idempotency_response(self, db, user_id, key, response):
        await db.execute(
            "UPDATE social.idempotency_keys SET response = $3 WHERE user_id = $1 AND key = $2",
            user_id,
            key,
            json.dumps(response),
        )

    async def list_conversations(self, user_id, row_count, after_time, after_id):
        order = " ORDER BY c.created_at DESC, c.id DESC LIMIT $2"

        if after_time is None:
            rows = await self.pool.fetch(
                SELECT_CONVERSATION + order,
                user_id,
                row_count,
            )
        else:
            after = " WHERE (c.created_at < $3 OR (c.created_at = $3 AND c.id < $4))"
            rows = await self.pool.fetch(
                SELECT_CONVERSATION + after + order,
                user_id,
                row_count,
                after_time,
                after_id,
            )
        return rows

    async def get_conversation(self, db, conversation_id, user_id):
        # db là self.pool, hoặc kết nối đang trong transaction để thấy nhóm vừa tạo.
        return await db.fetchrow(
            SELECT_CONVERSATION + " WHERE c.id = $2",
            user_id,
            conversation_id,
        )

    async def list_conversation_members(self, conversation_id, row_count, after_name, after_id):
        order = " ORDER BY u.username, u.id LIMIT $2"

        if after_name is None:
            rows = await self.pool.fetch(
                SELECT_MEMBERS + order,
                conversation_id,
                row_count,
            )
        else:
            after = " AND (u.username > $3 OR (u.username = $3 AND u.id > $4))"
            rows = await self.pool.fetch(
                SELECT_MEMBERS + after + order,
                conversation_id,
                row_count,
                after_name,
                after_id,
            )
        return rows


async def migrate():
    app_folder = os.path.dirname(__file__)
    schema_path = os.path.join(app_folder, "schema.sql")
    with open(schema_path, encoding="utf-8") as file:
        schema = file.read()

    db = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        await db.execute(schema)
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(migrate())
