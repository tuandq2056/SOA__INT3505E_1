import io
import json
import wave
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from app.domain import ChatError, User
from app.main import create_app
from app.summary import OllamaSummarizer
from app.transcription import VoiceTranscriber


def test_whisper_accepts_the_uploaded_audio_format_without_downloading_weights():
    wav = io.BytesIO()
    with wave.open(wav, "wb") as writer:
        writer.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        writer.writeframes(b"\0\0" * 16000)
    objects = Mock()
    objects.get.return_value = wav.getvalue()
    transcriber = VoiceTranscriber(None, objects)
    transcriber.model = Mock()

    def transcribe(audio, **options):
        assert audio.shape == (16000,) and audio.dtype == "float32"
        assert options == {"task": "transcribe", "multilingual": True, "vad_filter": True}
        return iter([Mock(text=" Xin chào. "), Mock(text=" Hello. ")]), None

    transcriber.model.transcribe.side_effect = transcribe
    assert transcriber._transcribe("voice") == "Xin chào. Hello."


def test_range_summary_validates_filters_and_authorizes_before_reading():
    room, user = uuid4(), User(uuid4(), "reader", 0)
    app = create_app()
    app.state.tokens = Mock()
    app.state.tokens.authenticate.return_value = user
    app.state.permissions = AsyncMock()
    app.state.store = AsyncMock()
    app.state.store.range_summary_source.return_value = (0, [])
    app.state.summarizer = AsyncMock()
    client = TestClient(app)
    url = f"/api/v1/conversations/{room}/summary"
    filters = {"start_at": "2026-12-07T00:00:00+07:00", "end_before": "2026-12-08T00:00:00+07:00"}
    for invalid in ({"limit": 0}, {"limit": 101}, {"limit": 1.5}, {"limit": True},
                    {"start_at": "2026-12-07T01:00:00"}, {"start_at": 1720000000},
                    {"start_at": filters["end_before"]}):
        assert client.post(url, json={**filters, **invalid}).status_code == 422
    app.state.permissions.require.side_effect = ChatError("CONVERSATION_NOT_FOUND", 404, "Missing")
    assert client.post(url, json=filters).status_code == 404
    app.state.store.range_summary_source.assert_not_awaited()
    app.state.permissions.require.side_effect = None
    empty = client.post(url, json=filters)
    assert empty.json() == {"status": "empty", "summary": None, "source_count": 0, "omitted_count": 0}
    assert app.state.store.range_summary_source.await_args.args[-1] == 100
    app.state.summarizer.summarize.assert_not_awaited()
    source = [{"seq": n, "text": str(n)} for n in range(131, 151)]
    app.state.store.range_summary_source.return_value = (150, source)
    app.state.summarizer.summarize.return_value = "Tóm tắt"
    ready = client.post(url, json={**filters, "limit": 20})
    assert ready.json() == {"status": "ready", "summary": "Tóm tắt", "source_count": 20, "omitted_count": 130}
    app.state.summarizer.summarize.assert_awaited_once_with(source)
    app.state.permissions.require.assert_awaited_with(room, user.id, "can_read")


@pytest.mark.parametrize("has_messages", [True, False])
def test_summary_endpoint_returns_snapshot_and_calls_ollama_only_for_unread_text(has_messages):
    room, user = uuid4(), User(uuid4(), "reader", 0)
    app = create_app()
    app.state.tokens = Mock()
    app.state.tokens.authenticate.return_value = user
    app.state.permissions = AsyncMock()
    app.state.store = AsyncMock()
    messages = [{"seq": 4, "text": "Chốt lịch họp"}] if has_messages else []
    app.state.store.unread_summary_source.return_value = (
        {"source_total": len(messages), "last_read_seq": 3, "latest_seq": 7}, messages)
    app.state.summarizer = AsyncMock()
    app.state.summarizer.summarize.return_value = "Chốt lịch họp."
    response = TestClient(app).post(f"/api/v1/conversations/{room}/unread-summary",
                                    headers={"Authorization": "Bearer fixture"})
    assert response.status_code == 200
    assert response.json() == {
        "status": "ready" if has_messages else "empty", "summary": "Chốt lịch họp." if has_messages else None,
        "source_count": len(messages), "omitted_count": 0, "last_read_seq": 3, "snapshot_seq": 7,
        "source_from_seq": 4 if has_messages else None, "source_to_seq": 4 if has_messages else None,
    }
    app.state.permissions.require.assert_awaited_once_with(room, user.id, "can_read")
    if has_messages:
        app.state.summarizer.summarize.assert_awaited_once_with(messages)
    else:
        app.state.summarizer.summarize.assert_not_awaited()


@pytest.mark.asyncio
async def test_long_transcript_retains_earlier_summary_across_batches():
    requests = []

    def reply(request):
        assert request.url.path == "/api/chat"
        payload = json.loads(request.content)
        assert payload["model"] == "local-model" and payload["stream"] is False
        requests.append(payload["messages"][1]["content"])
        return httpx.Response(200, json={"done": True, "message": {"content": f"Bản {len(requests)}"}})

    messages = [{"username": name, "sent_at": "2026-12-07T08:00:00Z", "text": "ờ" * 3500} for name in ("Mai", "An")]
    async with httpx.AsyncClient(base_url="http://ollama", transport=httpx.MockTransport(reply)) as client:
        assert await OllamaSummarizer(client, "local-model").summarize(messages) == "Bản 2"
    assert '"Mai"' in requests[0] and '"An"' not in requests[0]
    assert "Bản 1" in requests[1] and '"An"' in requests[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["timeout", "missing-model", "bad-json", "empty", "truncated"])
async def test_ollama_failures_map_to_summary_unavailable(fault):
    def reply(request):
        if fault == "timeout":
            raise httpx.ReadTimeout("fixture", request=request)
        if fault == "missing-model":
            return httpx.Response(404)
        if fault == "bad-json":
            return httpx.Response(200, text="invalid")
        return httpx.Response(200, json={"done": True, "done_reason": "length" if fault == "truncated" else "stop",
                                         "message": {"content": "Partial" if fault == "truncated" else " "}})

    async with httpx.AsyncClient(base_url="http://ollama", transport=httpx.MockTransport(reply)) as client:
        with pytest.raises(ChatError) as error:
            await OllamaSummarizer(client, "local-model").summarize([
                {"username": "Mai", "sent_at": "2026-12-07T08:00:00Z", "text": "Tin mới"}])
    assert (error.value.status, error.value.code) == (503, "SUMMARY_UNAVAILABLE")
