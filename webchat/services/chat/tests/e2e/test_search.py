import json
from unicodedata import normalize
from uuid import uuid4

import httpx
import pytest

from tests.contract.test_wire import validate
from tests.e2e.test_media import recording
from tests.helpers import HTTP, identity, new_delivery, policy, send_frame, session


async def send(ws, command):
    await ws.send(json.dumps(command))
    return (await new_delivery(ws))["message"]


async def page(http, url, **params):
    response = await http.get(url, params=params)
    assert response.status_code == 200, response.text
    result = response.json()
    validate("openapi.yaml", "schemas/MessagePage", result)
    return result


@pytest.mark.asyncio
async def test_literal_vietnamese_search_only_in_text_of_requested_room():
    room, other_room = uuid4(), uuid4()
    sender, sender_token = identity()
    reader, reader_token = identity()
    for conversation in (room, other_room):
        await policy(conversation, sender, can_read=True, can_send=True)
    await policy(room, reader, can_read=True, can_send=False)
    async with session(sender_token, other_room) as ws:
        await send(ws, send_frame(other_room, "BÁO CÁO"))

    path = f"/api/v1/conversations/{room}"
    url = path + "/messages/search"
    async with httpx.AsyncClient(base_url=HTTP, headers={"Authorization": f"Bearer {reader_token}"}) as http:
        async with session(sender_token, room) as ws:
            upper = await send(ws, send_frame(room, "BÁO CÁO"))
            plain = await send(ws, send_frame(room, "bao cao"))
            decomposed = await send(ws, send_frame(room, normalize("NFD", "Nộp báo cáo cuối kỳ")))
            symbols = await send(ws, send_frame(room, "Đạt 100%_OK"))
            for kind, data in [("file", b"bao cao"), ("audio", recording())]:
                uploaded = await http.post(path + "/attachments", headers={"Authorization": f"Bearer {sender_token}"},
                                           data={"kind": kind}, files={"file": ("BÁO CÁO", data)})
                assert uploaded.status_code == 201, uploaded.text
                await send(ws, send_frame(room, content={"type": kind, "attachment_id": uploaded.json()["id"]}))

        expected = {"items": [decomposed, upper], "has_more": False}
        response = await http.get(url + "?q=b%C3%A1o%20c%C3%A1o")
        assert response.status_code == 200 and response.json() == expected
        for q in (normalize("NFD", "  BÁO CÁO\t"), "ÁO CÁ"):
            assert await page(http, url, q=q) == expected
        assert await page(http, url, q="BAO CAO") == {"items": [plain], "has_more": False}
        for q in ("%", "_", "đạt"):
            assert await page(http, url, q=q) == {"items": [symbols], "has_more": False}
        assert await page(http, url, q="không có") == {"items": [], "has_more": False}


@pytest.mark.asyncio
async def test_search_pages_count_matches_across_new_sends():
    room, (user, token) = uuid4(), identity()
    await policy(room, user, can_read=True, can_send=True)
    url = f"/api/v1/conversations/{room}/messages/search"
    matches = []
    async with httpx.AsyncClient(base_url=HTTP, headers={"Authorization": f"Bearer {token}"}) as http:
        async with session(token, room) as ws:
            for seq in range(1, 65):
                text = "báo cáo" if seq % 2 == 0 else "lịch trực"
                saved = await send(ws, send_frame(room, text))
                if seq % 2 == 0:
                    matches.append(saved)
            first = await page(http, url, q="cáo")
            assert first == {"items": matches[2:][::-1], "has_more": True}
            await send(ws, send_frame(room, "báo cáo mới"))
        cursor = first["items"][-1]["seq"]
        assert await page(http, url, q="cáo", before_seq=cursor, limit=2) == {
            "items": matches[:2][::-1], "has_more": False,
        }
        assert await page(http, url, q="cáo", before_seq=0) == {"items": [], "has_more": False}


@pytest.mark.asyncio
async def test_search_permissions_and_query_validation():
    room, (user, token) = uuid4(), identity()
    url = f"/api/v1/conversations/{room}/messages/search"
    async with httpx.AsyncClient(base_url=HTTP) as http:
        response = await http.get(url, params={"q": "a"})
        assert response.status_code == 401 and response.json()["error"]["code"] == "UNAUTHENTICATED"
        http.headers["Authorization"] = f"Bearer {token}"
        for rule, status, code in [({"status": 404}, 404, "CONVERSATION_NOT_FOUND"),
                                   ({"can_read": False, "can_send": False}, 404, "CONVERSATION_NOT_FOUND"),
                                   ({"status": 503}, 503, "SOCIAL_UNAVAILABLE")]:
            await policy(room, user, **rule)
            response = await http.get(url, params={"q": "a"})
            assert response.status_code == status and response.json()["error"]["code"] == code
        await policy(room, user, can_read=True, can_send=False)
        for params in ({}, {"q": ""}, {"q": " \t\u00a0"}, {"q": "🪷" * 201}, {"q": "a", "limit": 0},
                       {"q": "a", "limit": 101}, {"q": "a", "before_seq": -1}, {"q": "a", "before_seq": 2**53}):
            response = await http.get(url, params=params)
            assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR"
            validate("openapi.yaml", "schemas/ErrorResponse", response.json())
        assert await page(http, url, q=" " + "🪷" * 200 + "\t", limit=100, before_seq=2**53 - 1) == {
            "items": [], "has_more": False,
        }
