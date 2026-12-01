import asyncio
import os
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest

from tests.helpers import HTTP, identity, policy


async def seed_messages(room, reader, other):
    # 1..45 and 49 are texts from the other user, 46 is the reader's own text,
    # 47 and 48 are a file and a recording from the other user.
    db = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        async with db.transaction():
            await db.execute("INSERT INTO chat.conversation_counter VALUES ($1, 49)", room)
            await db.execute("""
                INSERT INTO chat.messages (id, conversation_id, seq, sender_id, sender_username, client_message_id, content)
                SELECT gen_random_uuid(), $1, seq, CASE WHEN seq = 46 THEN $2::uuid ELSE $3::uuid END,
                       'test', gen_random_uuid(),
                       json_build_object('type', CASE seq WHEN 47 THEN 'file' WHEN 48 THEN 'audio' ELSE 'text' END)
                FROM generate_series(1, 49) AS seq
            """, room, UUID(reader), UUID(other))
    finally:
        await db.close()


@pytest.mark.asyncio
async def test_read_state_through_gateway():
    room = uuid4()
    reader, token = identity()
    other, other_token = identity()
    for user in (reader, other):
        await policy(room, user, can_read=True, can_send=False)
    url = f"/api/v1/conversations/{room}/read-state"
    empty = {"last_read_seq": 0, "latest_seq": 0, "unread_text_count": 0}
    async with httpx.AsyncClient(base_url=HTTP, headers={"Authorization": f"Bearer {token}"}) as http:
        assert (await http.get(url)).json() == empty
        assert (await http.put(url, json={"through_seq": 0})).json() == empty
        assert (await http.put(url, json={"through_seq": 1})).json()["error"]["code"] == "READ_AHEAD"
        await seed_messages(room, reader, other)
        assert (await http.get(url)).json() == {"last_read_seq": 0, "latest_seq": 49, "unread_text_count": 46}

        state = {"last_read_seq": 45, "latest_seq": 49, "unread_text_count": 1}
        for seq in (45, 40, 45, 0):
            response = await http.put(url, json={"through_seq": seq})
            assert response.status_code == 200
            assert response.json() == state
        ahead = await http.put(url, json={"through_seq": 50})
        assert ahead.status_code == 422 and ahead.json()["error"]["code"] == "READ_AHEAD"
        assert (await http.get(url)).json() == state

        # Independent tabs compete to create the other user's first marker.
        headers = {"Authorization": f"Bearer {other_token}"}
        assert (await http.get(url, headers=headers)).json() == {
            "last_read_seq": 0, "latest_seq": 49, "unread_text_count": 1,
        }
        updates = await asyncio.gather(*(http.put(url, headers=headers, json={"through_seq": seq})
                                         for seq in (40, 49, 45, 41)))
        assert all(r.status_code == 200 for r in updates)
        assert (await http.get(url, headers=headers)).json() == {
            "last_read_seq": 49, "latest_seq": 49, "unread_text_count": 0,
        }
        assert (await http.get(url)).json() == state


@pytest.mark.asyncio
async def test_read_state_permissions_and_validation():
    room, (user, token) = uuid4(), identity()
    url = f"/api/v1/conversations/{room}/read-state"
    async with httpx.AsyncClient(base_url=HTTP) as http:
        for method, params in (("GET", {}), ("PUT", {"json": {"through_seq": 0}})):
            response = await http.request(method, url, **params)
            assert response.status_code == 401 and response.json()["error"]["code"] == "UNAUTHENTICATED"
            response = await http.request(method, url, headers={"Authorization": f"Bearer {token}"}, **params)
            assert response.status_code == 404 and response.json()["error"]["code"] == "CONVERSATION_NOT_FOUND"
        await policy(room, user, can_read=True, can_send=False)
        for body in ({}, {"through_seq": -1}, {"through_seq": True}, {"through_seq": 2**53},
                     {"through_seq": "1"}, {"through_seq": 0, "user_id": user}):
            response = await http.put(url, json=body, headers={"Authorization": f"Bearer {token}"})
            assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR"
