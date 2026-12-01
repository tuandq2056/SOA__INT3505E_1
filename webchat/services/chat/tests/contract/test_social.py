from uuid import UUID

import httpx
import pytest
from pact import Pact, match

from app.domain import ChatError
from app.security import SocialPermissions, Tokens


@pytest.mark.asyncio
@pytest.mark.parametrize("status, policy, expected", [
    (200, {"can_read": True, "can_send": True}, None),
    (200, {"can_read": True, "can_send": False}, "FRIENDSHIP_REQUIRED"),
    (401, {"error": {"code": "UNAUTHENTICATED"}}, "SOCIAL_UNAVAILABLE"),
    (404, {"error": {"code": "CONVERSATION_NOT_FOUND"}}, "CONVERSATION_NOT_FOUND"),
])
async def test_permissions_consumer(status, policy, expected):
    room = UUID("c1000000-0000-4000-8000-000000000001")
    user = UUID("a1000000-0000-4000-8000-000000000001")
    if status != 200:
        policy = {"request_id": str(room), "error": {**policy["error"], "message": "Permission check failed."}}
    pact = Pact("Chat", "Social")
    (pact.upon_receiving(f"GET permissions with status {status} and result {expected}")
         .with_request("GET", f"/internal/v1/conversations/{room}/members/{user}/permissions")
         .with_header("Authorization", match.regex("Bearer fixture", regex=r"Bearer .+"))
         .will_respond_with(status).with_body(policy, content_type="application/json"))
    with pact.serve() as mock_social:
        async with httpx.AsyncClient(base_url=str(mock_social.url)) as client:
            adapter = SocialPermissions(client, Tokens())
            if expected:
                with pytest.raises(ChatError) as err:
                    await adapter.require(room, user, "can_send")
                assert err.value.code == expected
            else:
                await adapter.require(room, user, "can_send")
