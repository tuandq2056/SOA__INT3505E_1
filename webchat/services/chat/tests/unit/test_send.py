from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.application import send_message
from app.domain import ChatError, Send, User

pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize("subscribed, failure, code", [
    (False, None, "NOT_SUBSCRIBED"),
    (True, ChatError("FRIENDSHIP_REQUIRED", 403, "denied"), "FRIENDSHIP_REQUIRED"),
    (True, ChatError("SOCIAL_UNAVAILABLE", 503, "timeout"), "SOCIAL_UNAVAILABLE"),
])
async def test_permission_gate(subscribed, failure, code):
    user = User(uuid4(), "long", 0)
    command = Send(type="message.send", request_id=uuid4(), conversation_id=uuid4(), client_message_id=uuid4(),
                   content={"type": "text", "text": "hello"})
    permissions, store = AsyncMock(), AsyncMock()
    permissions.require.side_effect = failure
    with pytest.raises(ChatError) as err:
        await send_message(user, command, subscribed, permissions, store)
    assert err.value.code == code
    if subscribed:
        permissions.require.assert_awaited_once_with(command.conversation_id, user.id, "can_send")
    else:
        permissions.require.assert_not_awaited()
    store.save.assert_not_awaited()
