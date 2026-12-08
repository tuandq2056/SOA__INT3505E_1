import os
import time
from uuid import uuid4

import httpx
import jwt
from app.main import create_app
from app.security import Tokens
from app.tts import AzureTtsClient
from fastapi.testclient import TestClient


def _auth_header(monkeypatch) -> dict[str, str]:
    monkeypatch.setenv("CHAT_JWT_ISSUER", os.getenv("CHAT_JWT_ISSUER", "webchat-identity"))
    monkeypatch.setenv("CHAT_USER_JWT_KEY", os.getenv("CHAT_USER_JWT_KEY", "test-user-jwt-secret-32-chars-min"))
    monkeypatch.setenv("CHAT_SERVICE_JWT_KEY", os.getenv("CHAT_SERVICE_JWT_KEY", "test-service-jwt-secret-32-chars"))
    token = jwt.encode(
        {
            "aud": "webchat",
            "iss": os.environ["CHAT_JWT_ISSUER"],
            "sub": str(uuid4()),
            "username": "linh",
            "exp": int(time.time()) + 120,
        },
        os.environ["CHAT_USER_JWT_KEY"],
        algorithm="HS256",
    )
    return {"Authorization": f"Bearer {token}"}


def test_tts_requires_auth(monkeypatch):
    headers = _auth_header(monkeypatch)
    assert headers["Authorization"].startswith("Bearer ")
    app = create_app()
    app.state.tokens = Tokens()
    res = TestClient(app).post("/api/v1/tts", json={"text": "Xin chào"})
    assert res.status_code == 401
    assert res.json()["error"]["code"] == "UNAUTHENTICATED"


def test_tts_returns_503_when_azure_key_missing(monkeypatch):
    headers = _auth_header(monkeypatch)
    app = create_app()
    app.state.tokens = Tokens()
    app.state.tts = AzureTtsClient(
        httpx.AsyncClient(transport=httpx.MockTransport(lambda _r: httpx.Response(200))),
        subscription_key="",
        region="eastasia",
    )
    res = TestClient(app).post("/api/v1/tts", json={"text": "Xin chào"}, headers=headers)
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "TTS_UNAVAILABLE"


def test_tts_synthesizes_vietnamese_female_voice_with_ssml_escape(monkeypatch):
    headers = _auth_header(monkeypatch)
    captured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        captured["body"] = request.content.decode("utf-8")
        return httpx.Response(200, content=b"ID3-MP3-AUDIO", headers={"Content-Type": "audio/mpeg"})

    app = create_app()
    app.state.tokens = Tokens()
    app.state.tts = AzureTtsClient(
        httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        subscription_key="secret-azure-key",
        region="eastasia",
    )

    res = TestClient(app).post(
        "/api/v1/tts",
        json={"text": "Chào A & B <test>"},
        headers=headers,
    )
    assert res.status_code == 200
    assert res.content == b"ID3-MP3-AUDIO"
    assert res.headers["content-type"].startswith("audio/mpeg")
    assert res.headers["cache-control"] == "no-store"
    assert captured["url"] == "https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1"
    req_headers = captured["headers"]
    assert isinstance(req_headers, dict)
    assert req_headers["ocp-apim-subscription-key"] == "secret-azure-key"
    assert req_headers["x-microsoft-outputformat"] == "audio-24khz-48kbitrate-mono-mp3"
    body = str(captured["body"])
    assert "name='vi-VN-HoaiMyNeural'" in body
    assert "Chào A &amp; B &lt;test&gt;" in body


def test_tts_rejects_blank_or_invalid_voice_and_handles_upstream_error(monkeypatch):
    headers = _auth_header(monkeypatch)
    app = create_app()
    app.state.tokens = Tokens()
    app.state.tts = AzureTtsClient(
        httpx.AsyncClient(transport=httpx.MockTransport(lambda _r: httpx.Response(502))),
        subscription_key="secret-azure-key",
        region="eastasia",
    )

    blank = TestClient(app).post("/api/v1/tts", json={"text": "   "}, headers=headers)
    assert blank.status_code == 422

    bad_voice = TestClient(app).post(
        "/api/v1/tts",
        json={"text": "Xin chào", "voice": "vi-VN-HoaiMyNeural' /><bad"},
        headers=headers,
    )
    assert bad_voice.status_code == 422

    upstream_err = TestClient(app).post("/api/v1/tts", json={"text": "Xin chào"}, headers=headers)
    assert upstream_err.status_code == 503
    assert upstream_err.json()["error"]["code"] == "TTS_UNAVAILABLE"
