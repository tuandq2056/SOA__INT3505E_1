import asyncio
import json
import os
from uuid import uuid4

import asyncpg
import pytest

from tests.helpers import exchange, frame, identity, new_delivery, policy, receive, send_frame, session

pytestmark = pytest.mark.asyncio


async def test_sender_only_ack_room_only_fanout_and_reconnect():
    room = str(uuid4())
    (a, ta), (b, tb), (_, stranger) = identity(), identity(), identity()
    for user in (a, b):
        await policy(room, user, can_read=True, can_send=True)
    cmd = send_frame(room)
    async with session(ta, room) as sender, session(tb, room) as reader, session(stranger) as outsider:
        await sender.send(json.dumps(cmd))
        ack = await new_delivery(sender)
        assert ack["request_id"] == cmd["request_id"]
        assert await receive(reader) == {"type": "message.created", "message": ack["message"]}
        assert ack["message"]["seq"] == 1
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(outsider.recv(), 0.15)
        async with session(ta, room) as new_socket:
            retry = {**cmd, "request_id": str(uuid4())}
            replay = await exchange(new_socket, retry)
            assert replay["replayed"] and replay["message"] == ack["message"]
            conflict = await exchange(new_socket, {**retry, "content": {"type": "text", "text": "changed"}})
            assert (conflict["code"], conflict["retryable"]) == ("CLIENT_MESSAGE_ID_CONFLICT", False)
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(reader.recv(), 0.2)
        # Rights can change while a valid subscription remains open.
        await policy(room, a, can_read=True, can_send=False)
        assert (await exchange(sender, cmd))["code"] == "FRIENDSHIP_REQUIRED"
        await policy(room, a, status=503)
        error = await exchange(sender, send_frame(room))
        assert error["code"] == "SOCIAL_UNAVAILABLE" and error["retryable"]
        assert (await exchange(outsider, frame("conversation.subscribe", conversation_id=room)))["code"] == "CONVERSATION_NOT_FOUND"


async def test_database_rejects_commit_no_ack_no_created_no_gap():
    room = uuid4()
    (user, token), (peer, second_token) = identity(), identity()
    for member in (user, peer):
        await policy(room, member, can_send=True, can_read=True)
    cmd = send_frame(room)
    # A deferred trigger fires at COMMIT, after both the message and outbox INSERT succeeded.
    # Scope this one-shot fault to this test's UUID in the isolated test database.
    trigger = "reject_" + room.hex
    db = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        await db.execute(f"""CREATE FUNCTION chat.{trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
                             BEGIN RAISE EXCEPTION 'intentional commit failure'; END $$;
                             CREATE CONSTRAINT TRIGGER {trigger} AFTER INSERT ON chat.messages
                             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
                             WHEN (NEW.conversation_id='{room}'::uuid) EXECUTE FUNCTION chat.{trigger}()""")
        async with session(token, room) as sender, session(second_token, room) as reader:
            failed = await exchange(sender, cmd)
            assert failed["type"] == "error" and failed["code"] == "CHAT_UNAVAILABLE" and failed["retryable"]
            for socket in (sender, reader):
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(socket.recv(), 0.15)
            assert await db.fetchval("SELECT count(*) FROM chat.messages WHERE conversation_id=$1", room) == 0
            assert await db.fetchval("SELECT last_seq FROM chat.conversation_counter WHERE conversation_id=$1", room) is None
            await db.execute(f"DROP TRIGGER {trigger} ON chat.messages")
            await sender.send(json.dumps(cmd))
            ack = await new_delivery(sender)
            assert ack["message"]["seq"] == 1
            assert (await receive(reader))["message"] == ack["message"]
    finally:
        await db.execute(f"DROP FUNCTION IF EXISTS chat.{trigger}() CASCADE")
        await db.close()


async def test_relay_picks_up_pending_event_without_another_send():
    room, (user, token) = uuid4(), identity()
    await policy(room, user, can_read=True, can_send=True)
    async with session(token, room) as ws:
        await ws.send(json.dumps(send_frame(room)))
        ack = await new_delivery(ws)
        # Simulate a relay that sent the bytes but lost its publication marker.
        db = await asyncpg.connect(os.environ["DATABASE_URL"])
        try:
            await db.execute("UPDATE chat.outbox SET published_at=NULL WHERE message_id=$1", ack["message"]["id"])
            assert await receive(ws) == {"type": "message.created", "message": ack["message"]}
            assert await db.fetchval("SELECT count(*) FROM chat.messages WHERE conversation_id=$1", room) == 1
        finally:
            await db.close()
