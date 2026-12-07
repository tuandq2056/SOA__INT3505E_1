import io
import json
import os
import subprocess
import wave
from datetime import timedelta
from urllib.parse import quote
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest
import pytest_asyncio

from tests.contract.test_wire import check_frame, validate
from tests.helpers import HTTP, exchange, identity, new_delivery, policy, send_frame, session


def recording(samples=8000, rate=8000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 1, rate, 0, "NONE", ""))
        wav.writeframes(b"\x80" * samples)
    return buf.getvalue()


@pytest_asyncio.fixture
async def uploader():
    room, (user, token) = str(uuid4()), identity()
    await policy(room, user, can_read=True, can_send=True)
    async with httpx.AsyncClient(base_url=HTTP, headers={"Authorization": "Bearer " + token}, timeout=30) as http:
        yield http, f"/api/v1/conversations/{room}/attachments"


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
    name = "ghi âm thử.dat"
    mime = "audio/wav" if kind == "audio" else "text/plain"
    disposition = "inline" if kind == "audio" else "attachment"
    outsider = {"Authorization": "Bearer " + identity()[1]}
    async with httpx.AsyncClient(base_url=HTTP) as http:
        # FormData permits the file to precede kind. Neither filename nor declared MIME describes the bytes.
        r = await http.post(path, headers=headers, files=[("file", (name, data, "image/png")), ("kind", (None, kind))])
        assert r.status_code == 201, r.text
        uploaded = r.json()
        validate("openapi.yaml", "schemas/Attachment", uploaded)
        assert uploaded == {"id": uploaded["id"], "kind": kind, "file_name": name, "media_type": mime,
                            "byte_size": len(data), **({"duration_ms": 1000} if kind == "audio" else {})}
        url = path + "/" + uploaded["id"] + "/content"
        for target, credentials, code in [(url, outsider, "CONVERSATION_NOT_FOUND"),
                                          (url, other_headers, "ATTACHMENT_NOT_FOUND"),
                                          (url.replace(room, other_room), headers, "ATTACHMENT_NOT_FOUND")]:
            denied = await http.get(target, headers=credentials)
            assert denied.status_code == 404 and denied.json()["error"]["code"] == code
        pending = await http.get(url, headers=headers)
        assert pending.status_code == 200 and pending.content == data
        assert pending.headers["Cache-Control"] == "private, no-store"
        assert pending.headers["Content-Type"] == mime
        assert pending.headers["Content-Disposition"] == f"{disposition}; filename*=UTF-8''{quote(name)}"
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
        await policy(room, b, can_read=True, can_send=False)
        result = await http.get(url, headers=other_headers)
        assert result.status_code == 200
        assert result.content == data and result.headers["Cache-Control"] == "private, no-store"
        assert result.headers["Content-Disposition"].startswith("inline" if kind == "audio" else "attachment")
        assert result.headers["Content-Type"] == uploaded["media_type"]
        assert (await http.get(url, headers=outsider)).status_code == 404
        await policy(room, a, status=404)
        assert (await http.get(url, headers=headers)).status_code == 404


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
        db = await asyncpg.connect(os.environ["DATABASE_URL"])
        try:
            before = await db.fetchval("SELECT clock_timestamp()")
            payload = {"data": {"kind": "file"}, "files": {"file": ("f", b"abc")}}
            r = await http.post(url, headers=headers, **payload)
            assert r.status_code == 201
            attachment_id = r.json()["id"]
            expires, after = await db.fetchrow(
                "SELECT expires_at, clock_timestamp() FROM chat.attachments WHERE id=$1", UUID(attachment_id))
            assert before + timedelta(hours=24) <= expires <= after + timedelta(hours=24)
            again = await http.post(url, headers=headers, **payload)
            assert again.status_code == 201 and again.json()["id"] != attachment_id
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
    ("audio", 0, 422, "INVALID_ATTACHMENT"),
    ("audio", 16, 415, "UNSUPPORTED_MEDIA_TYPE"),
    ("audio", 10 * 1024**2 + 1, 413, "UPLOAD_TOO_LARGE"),
    ("file", 25 * 1024**2 + 1, 413, "UPLOAD_TOO_LARGE"),
    ("file", 27 * 1024**2, 413, "UPLOAD_TOO_LARGE"),
])
async def test_upload_limits(uploader, kind, size, status, code):
    http, path = uploader
    response = await http.post(path, data={"kind": kind}, files={"file": ("test", b"x" * size)})
    assert response.status_code == status
    validate("openapi.yaml", "schemas/ErrorResponse", response.json())
    assert response.json()["error"]["code"] == code


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,size", [("file", 1), ("file", 25 * 1024**2), ("audio", 10 * 1024**2)])
async def test_inclusive_byte_limits(uploader, kind, size):
    http, path = uploader
    data = recording(size - 44, 48000) if kind == "audio" else bytes(size)
    assert len(data) == size
    response = await http.post(path, data={"kind": kind}, files={"file": ("test", data)})
    assert response.status_code == 201, response.text
    assert response.json()["byte_size"] == size


@pytest.mark.asyncio
async def test_upload_and_download_check_current_social_permissions():
    room, (user, token) = str(uuid4()), identity()
    path = f"/api/v1/conversations/{room}/attachments"
    headers = {"Authorization": "Bearer " + token}
    upload = {"files": {"file": ("f", b"x")}, "data": {"kind": "file"}}
    async with httpx.AsyncClient(base_url=HTTP) as http:
        await policy(room, user, can_read=True, can_send=True)
        created = await http.post(path, headers=headers, **upload)
        assert created.status_code == 201
        url = path + "/" + created.json()["id"] + "/content"
        await policy(room, user, can_read=True, can_send=False)
        denied = await http.post(path, headers=headers, **upload)
        assert denied.status_code == 403 and denied.json()["error"]["code"] == "FRIENDSHIP_REQUIRED"
        assert (await http.get(url, headers=headers)).status_code == 200
        for social_status, status, code in [(404, 404, "CONVERSATION_NOT_FOUND"), (503, 503, "SOCIAL_UNAVAILABLE")]:
            await policy(room, user, status=social_status)
            for denied in (await http.get(url, headers=headers), await http.post(path, headers=headers, **upload)):
                assert denied.status_code == status and denied.json()["error"]["code"] == code


@pytest.mark.asyncio
@pytest.mark.parametrize("samples,status", [(300 * 8000, 201), (300 * 8000 + 1, 422)])
async def test_audio_duration_limit(uploader, samples, status):
    http, path = uploader
    response = await http.post(path, data={"kind": "audio"}, files={"file": ("recording", recording(samples))})
    assert response.status_code == status, response.text
    if status == 201:
        assert response.json()["duration_ms"] == 300000
    else:
        assert response.json()["error"]["code"] == "INVALID_ATTACHMENT"


@pytest.mark.asyncio
@pytest.mark.parametrize("muxer,codec,options,mime", [
    ("webm", "libopus", [], "audio/webm"),  # Non-seekable output lacks a duration header, like MediaRecorder.
    ("ogg", "libopus", [], "audio/ogg"),
    ("mp4", "aac", ["-movflags", "empty_moov+frag_keyframe"], "audio/mp4"),
    ("mp3", "libmp3lame", [], "audio/mpeg"),
    ("matroska", "libopus", [], None),
    ("mov", "aac", ["-movflags", "empty_moov+frag_keyframe"], None),
    ("flac", "flac", [], None),
])
async def test_recording_container(uploader, muxer, codec, options, mime):
    http, path = uploader
    data = subprocess.check_output(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc",
                                    "-t", "1", "-c:a", codec, *options, "-f", muxer, "pipe:1"])
    response = await http.post(path, data={"kind": "audio"}, files={"file": ("recording.wav", data, "audio/wav")})
    if mime:
        assert response.status_code == 201, response.text
        assert response.json()["media_type"] == mime
        assert 950 <= response.json()["duration_ms"] <= 1100  # codec padding
    else:
        assert response.status_code == 415 and response.json()["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE"


@pytest.mark.asyncio
@pytest.mark.parametrize("parts", [
    [("kind", (None, "file"))],
    [("file", ("f", b"x"))],
    [("kind", (None, "image")), ("file", ("f", b"x"))],
    [("kind", (None, "file")), ("file", ("f", b"x")), ("file", ("g", b"y"))],
    [("kind", (None, "file")), ("file", ("f", b"x")), ("kind", (None, "audio"))],
    [("kind", (None, "file")), ("file", (None, "no binary part"))],
])
async def test_invalid_multipart_shape(uploader, parts):
    http, path = uploader
    response = await http.post(path, files=parts)
    assert response.status_code == 422 and response.json()["error"]["code"] == "VALIDATION_ERROR"


@pytest.mark.asyncio
async def test_video_track_is_not_an_audio_attachment(uploader):
    http, path = uploader
    video = subprocess.check_output(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16",
                                     "-f", "lavfi", "-i", "anullsrc", "-t", "0.1", "-c:v", "libvpx",
                                     "-c:a", "libopus", "-f", "webm", "pipe:1"])
    response = await http.post(path, data={"kind": "audio"}, files={"file": ("a.webm", video, "audio/webm")})
    assert response.status_code == 415 and response.json()["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE"


@pytest.mark.asyncio
@pytest.mark.parametrize("content_type,status,code", [
    ("application/json", 415, "UNSUPPORTED_MEDIA_TYPE"),
    ("multipart/form-data", 422, "VALIDATION_ERROR"),
    ("multipart/form-data; boundary=part", 422, "VALIDATION_ERROR"),
])
async def test_invalid_upload_envelope(uploader, content_type, status, code):
    http, path = uploader
    response = await http.post(path, headers={"Content-Type": content_type}, content=b"invalid form")
    assert response.status_code == status and response.json()["error"]["code"] == code
