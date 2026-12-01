import json
from uuid import uuid4

import httpx
import pytest

from tests.contract.test_wire import validate
from tests.helpers import HTTP, identity, new_delivery, policy, send_frame, session


@pytest.mark.asyncio
async def test_history_cursors_across_new_sends():
    room, other_room = uuid4(), uuid4()
    sender, sender_token = identity()
    reader, token = identity()
    await policy(room, sender, can_read=True, can_send=True)
    await policy(room, reader, can_read=True, can_send=False)
    await policy(other_room, sender, can_read=True, can_send=True)
    url = f"/api/v1/conversations/{room}/messages"
    async with session(sender_token, other_room) as ws:
        await ws.send(json.dumps(send_frame(other_room)))
        await new_delivery(ws)

    async with httpx.AsyncClient(base_url=HTTP, headers={"Authorization": f"Bearer {token}"}) as http:
        async def page(**params):
            response = await http.get(url, params=params)
            assert response.status_code == 200, response.text
            result = response.json()
            validate("openapi.yaml", "schemas/MessagePage", result)
            return result

        empty = {"items": [], "has_more": False}
        assert await page() == empty
        sent = []
        async with session(sender_token, room) as ws:
            for _ in range(32):
                await ws.send(json.dumps(send_frame(room)))
                sent.append((await new_delivery(ws))["message"])
            newest = await page()
            assert newest == {"items": sent[2:][::-1], "has_more": True}

            # The old cursor must still pick up exactly where the first page ended.
            await ws.send(json.dumps(send_frame(room)))
            new_message = (await new_delivery(ws))["message"]
        older = await page(before_seq=newest["items"][-1]["seq"], limit=2)
        assert older == {"items": sent[:2][::-1], "has_more": False}
        assert await page(before_seq=older["items"][-1]["seq"]) == empty

        first = await page(after_seq=28, through_seq=32, limit=2)
        assert first == {"items": sent[28:30], "has_more": True}
        second = await page(after_seq=first["items"][-1]["seq"], through_seq=32, limit=2)
        assert second == {"items": sent[30:], "has_more": False}
        assert await page(after_seq=32, through_seq=32) == empty
        assert await page(after_seq=32, limit=1) == {"items": [new_message], "has_more": False}
        assert await page(after_seq=0, limit=100) == {"items": [*sent, new_message], "has_more": False}
        assert await page(before_seq=0) == empty


@pytest.mark.asyncio
async def test_history_permissions_and_invalid_ranges():
    room, (user, token) = uuid4(), identity()
    url = f"/api/v1/conversations/{room}/messages"
    async with httpx.AsyncClient(base_url=HTTP) as http:
        assert (await http.get(url)).status_code == 401
        http.headers["Authorization"] = f"Bearer {token}"
        denied = await http.get(url)
        assert denied.status_code == 404 and denied.json()["error"]["code"] == "CONVERSATION_NOT_FOUND"
        await policy(room, user, can_read=True, can_send=False)
        for params in ({"before_seq": 5, "after_seq": 0}, {"through_seq": 0},
                       {"before_seq": 9, "through_seq": 9}, {"after_seq": 45, "through_seq": 40}):
            response = await http.get(url, params=params)
            assert response.status_code == 422 and response.json()["error"]["code"] == "INVALID_RANGE"
        for params in ({"limit": 0}, {"limit": 101}, {"before_seq": -1}, {"after_seq": 2**53}):
            response = await http.get(url, params=params)
            assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR"
