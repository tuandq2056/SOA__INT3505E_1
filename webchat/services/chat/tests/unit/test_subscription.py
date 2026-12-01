from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.domain import RoomCommand, User
from app.socket import Peer, Rooms, handle


@pytest.mark.asyncio
async def test_subscribe_registers_before_reading_latest_seq():
    room = uuid4()
    peer = Peer(AsyncMock())
    peer.user = User(uuid4(), "long", 0)
    rooms = Rooms()
    permissions = AsyncMock()

    async def latest(conversation_id):
        permissions.require.assert_awaited_once_with(room, peer.user.id, "can_read")
        assert conversation_id == room and peer in rooms.members[room]
        assert peer.lock.locked()
        return 7

    state = SimpleNamespace(rooms=rooms, permissions=permissions, store=SimpleNamespace(latest=latest))
    cmd = RoomCommand(type="conversation.subscribe", request_id=uuid4(), conversation_id=room)
    await handle(state, peer, cmd)
    peer.socket.send_json.assert_awaited_once_with({
        "type": "conversation.subscribed", "request_id": str(cmd.request_id),
        "conversation_id": str(room), "latest_seq": 7,
    })
