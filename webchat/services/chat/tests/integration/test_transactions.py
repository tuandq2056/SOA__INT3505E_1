import asyncio
import os
from uuid import uuid4

import asyncpg
import pytest

from app.domain import ChatError, Send, User
from app.postgres import Postgres
from tests.helpers import send_frame

pytestmark = pytest.mark.asyncio


async def test_two_senders_consecutive_and_racing_retries():
    room = uuid4()
    a, b = User(uuid4(), "long", 0), User(uuid4(), "lam", 0)
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=2, max_size=10) as pool:
        store = Postgres(pool)
        cmd = Send(**send_frame(room))
        # Same client key is independent across senders, even on the first send in a new room.
        results = await asyncio.gather(*(store.save(user, cmd) for user in [a, b] * 5))
        assert sorted(m["seq"] for m, replayed in results if not replayed) == [1, 2]
        assert sum(replayed for _, replayed in results) == 8
        assert len({m["id"] for m, _ in results}) == 2
        assert await store.latest(room) == 2
        rows = await pool.fetch("""SELECT seq FROM chat.messages m JOIN chat.outbox o ON o.message_id=m.id
                                   WHERE conversation_id=$1 ORDER BY seq""", room)
        assert [r["seq"] for r in rows] == [1, 2]


async def test_racing_different_payload_same_key():
    room, user = uuid4(), User(uuid4(), "long", 0)
    first = Send(**send_frame(room))
    second = Send(**send_frame(room, "changed", client_message_id=first.client_message_id))
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=2) as pool:
        store = Postgres(pool)
        results = await asyncio.gather(store.save(user, first), store.save(user, second), return_exceptions=True)
        assert [e.code for e in results if isinstance(e, ChatError)] == ["CLIENT_MESSAGE_ID_CONFLICT"]
        assert await store.latest(room) == 1
