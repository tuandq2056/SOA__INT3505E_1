import io
import json
import os
import wave
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest

from tests.contract.test_wire import check_frame, validate
from tests.helpers import HTTP, exchange, identity, new_delivery, policy, send_frame, session


def recording():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 1, 8000, 0, "NONE", ""))
        wav.writeframes(b"\x80" * 8000)
    return buf.getvalue()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind, data", [("file", b"chat attachment"), ("audio", recording())])
async def test_upload_bind_download(kind, data):
    room, other_room = str(uuid4()), str(uuid4())
    (a, sender), (b, other) = identity(), identity()
    for r, u in [(room, a), (room, b), (other_room, a)]:
        await policy(r, u, can_read=True, can_send=True)
    headers = {"Authorization": "Bearer " + sender}
    other_headers = {"Authorization": "Bearer " + other}
    path = f"/api/v1/conversations/{room}/attachments"
    async with httpx.AsyncClient(base_url=HTTP) as http:
        r = await http.post(path, headers=headers, data={"kind": kind}, files={"file": ("demo", data, "application/unknown")})
        assert r.status_code == 201, r.text
        uploaded = r.json()
        validate("openapi.yaml", "schemas/Attachment", uploaded)
        if kind == "audio":
            assert uploaded["duration_ms"] == 1000 and uploaded["media_type"] == "audio/wav"
        url = path + "/" + uploaded["id"] + "/content"
        assert (await http.get(url, headers=other_headers)).status_code == 404
        assert (await http.get(url, headers=headers)).content == data
        cmd = send_frame(room, content={"type": kind, "attachment_id": uploaded["id"]})
        async with session(other, room) as wrong_user, session(sender, other_room) as wrong_room:
            assert (await exchange(wrong_user, cmd))["code"] == "ATTACHMENT_NOT_FOUND"
            assert (await exchange(wrong_room, {**cmd, "conversation_id": other_room}))["code"] == "ATTACHMENT_NOT_FOUND"
        async with session(sender, room) as ws:
            mismatch = {**cmd, "content": {**cmd["content"], "type": "file" if kind == "audio" else "audio"}}
            assert (await exchange(ws, mismatch))["code"] == "ATTACHMENT_KIND_MISMATCH"
            await ws.send(json.dumps(cmd))
            ack = await new_delivery(ws)
            check_frame(ack)
            assert ack["message"]["content"] == {"type": kind, "attachment": uploaded}
            assert (await exchange(ws, cmd))["replayed"]
            assert (await exchange(ws, {**cmd, "client_message_id": str(uuid4())}))["code"] == "ATTACHMENT_IN_USE"
        result = await http.get(url, headers=other_headers)
        assert result.content == data and result.headers["Cache-Control"] == "private, no-store"
        assert result.headers["Content-Disposition"].startswith("inline" if kind == "audio" else "attachment")
        assert result.headers["Content-Type"] == uploaded["media_type"]


@pytest.mark.asyncio
async def test_expired_attachment_and_social_down():
    room, (user, token) = str(uuid4()), identity()
    headers = {"Authorization": "Bearer " + token}
    url = f"/api/v1/conversations/{room}/attachments"
    async with httpx.AsyncClient(base_url=HTTP) as http:
        await policy(room, user, status=503)
        r = await http.post(url, headers=headers)
        assert r.status_code == 503 and r.json()["error"]["code"] == "SOCIAL_UNAVAILABLE"
        await policy(room, user, can_read=True, can_send=True)
        r = await http.post(url, headers=headers, data={"kind": "file"}, files={"file": ("f", b"abc")})
        attachment_id = r.json()["id"]
        db = await asyncpg.connect(os.environ["DATABASE_URL"])
        try:
            await db.execute("UPDATE chat.attachments SET expires_at=now() WHERE id=$1", UUID(attachment_id))
        finally:
            await db.close()
        async with session(token, room) as ws:
            result = await exchange(ws, send_frame(room, content={"type": "file", "attachment_id": attachment_id}))
            assert result["code"] == "ATTACHMENT_NOT_FOUND"
        assert (await http.get(url + "/" + attachment_id + "/content", headers=headers)).status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("kind, size, status, code", [
    ("file", 0, 422, "INVALID_ATTACHMENT"),
    ("audio", 16, 415, "UNSUPPORTED_MEDIA_TYPE"),
    ("audio", 10 * 1024**2 + 1, 413, "UPLOAD_TOO_LARGE"),
    ("file", 27 * 1024**2, 413, "UPLOAD_TOO_LARGE"),
])
async def test_upload_limits(kind, size, status, code):
    room, (user, token) = str(uuid4()), identity()
    await policy(room, user, can_read=True, can_send=True)
    async with httpx.AsyncClient(base_url=HTTP) as http:
        response = await http.post(f"/api/v1/conversations/{room}/attachments",
                                   headers={"Authorization": "Bearer " + token}, data={"kind": kind},
                                   files={"file": ("test", b"x" * size)})
    assert response.status_code == status
    validate("openapi.yaml", "schemas/ErrorResponse", response.json())
    assert response.json()["error"]["code"] == code
