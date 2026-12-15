from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.media import metadata
from app.security import Tokens
from app.socket import Rooms
from tests.helpers import frame, identity, send_frame


def test_readiness_uses_store_from_factory_instance():
    for _ in range(2):
        app = create_app()
        pool = AsyncMock()
        app.state.store = SimpleNamespace(pool=pool)
        assert TestClient(app).get("/health/ready").json() == {"status": "ready"}
        pool.fetchval.assert_awaited_once()


def test_unhandled_http_error_returns_traceable_json(caplog):
    app = create_app()
    app.state.store = SimpleNamespace(pool=AsyncMock())
    app.state.store.pool.fetchval.side_effect = RuntimeError("internal details")
    response = TestClient(app, raise_server_exceptions=False).get("/health/ready")
    assert response.status_code == 500
    body = response.json()
    assert body["error"] == {"code": "INTERNAL_ERROR", "message": "Internal server error."}
    assert str(UUID(body["request_id"])) in caplog.text


def test_blank_messages_never_reach_storage_and_valid_text_keeps_spacing():
    app = create_app()
    app.state.tokens = Tokens()
    app.state.permissions = AsyncMock()
    app.state.rooms = Rooms()
    app.state.store = AsyncMock()
    app.state.store.latest.return_value = 0
    app.state.store.save.return_value = ({"seq": 1}, False)
    app.state.wake = Mock()
    room = str(uuid4())
    with TestClient(app).websocket_connect("/ws/v1/chat") as ws:
        ws.send_json(frame("session.authenticate", access_token=identity()[1]))
        assert ws.receive_json()["type"] == "session.ready"
        ws.send_json(frame("conversation.subscribe", conversation_id=room))
        assert ws.receive_json()["type"] == "conversation.subscribed"
        for text in ("", "   ", "\t\r\n", "\u00a0\u2003"):
            ws.send_json(send_frame(room, text))
            assert ws.receive_json()["code"] == "INVALID_FRAME"
        app.state.store.save.assert_not_awaited()
        text = "  hello\n  world  "
        ws.send_json(send_frame(room, text))
        assert ws.receive_json()["type"] == "message.ack"
        assert app.state.store.save.await_args.args[1].content.text == text


@pytest.mark.parametrize("data", [b"\x00", bytes(1024), b"<!doctype html><html><body>demo</body></html>"])
def test_reject_unsupported_file_before_storage_despite_pdf_name_and_header(data):
    app = create_app()
    app.state.tokens = Tokens()
    app.state.permissions = AsyncMock()
    app.state.store = Mock()
    app.state.objects = Mock()
    response = TestClient(app).post(
        f"/api/v1/conversations/{uuid4()}/attachments",
        headers={"Authorization": "Bearer " + identity()[1]}, data={"kind": "file"},
        files={"file": ("report.pdf", data, "application/pdf")},
    )
    assert response.status_code == 415
    assert response.json()["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE"
    app.state.store.pool.acquire.assert_not_called()
    app.state.objects.put.assert_not_called()


@pytest.mark.parametrize("data,mime", [
    (b"x", "text/plain"), (b"chat attachment", "text/plain"),
    (b"%PDF-1.4\n", "application/pdf"), (b"GIF89a\x01\x00\x01\x00", "image/gif"),
])
def test_allowed_file_metadata(data, mime):
    assert metadata("file", data) == (mime, None)
