import os
import time
from uuid import uuid4

import httpx
import jwt
import pytest

from app.domain import ChatError
from app.security import SocialPermissions, Tokens


@pytest.mark.parametrize("bad", ["aud", "iss", "exp", "sub", "signature"])
def test_reject_invalid_identity_token(bad):
    claims = {"aud": "webchat", "iss": os.environ["CHAT_JWT_ISSUER"], "sub": str(uuid4()),
              "username": "long", "exp": int(time.time()) + 60}
    key = os.environ["CHAT_USER_JWT_KEY"]
    if bad == "signature":
        key = "different-secret-for-this-test-case"
    else:
        claims[bad] = 0 if bad == "exp" else "invalid"
    with pytest.raises(ChatError, match="Invalid"):
        Tokens().authenticate(jwt.encode(claims, key))


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["timeout", "invalid-json", "invalid-boolean"])
async def test_fail_closed_on_social_fault(fault):
    def reply(request):
        if fault == "timeout":
            raise httpx.ReadTimeout("fixture", request=request)
        if fault == "invalid-json":
            return httpx.Response(200, text="invalid")
        return httpx.Response(200, json={"can_read": True, "can_send": "false"})

    async with httpx.AsyncClient(base_url="http://social", transport=httpx.MockTransport(reply)) as client:
        with pytest.raises(ChatError) as err:
            await SocialPermissions(client, Tokens()).require(uuid4(), uuid4(), "can_send")
        assert err.value.code == "SOCIAL_UNAVAILABLE" and err.value.status == 503
