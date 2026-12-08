import asyncio
import os
import re
from typing import Annotated
from xml.sax.saxutils import escape

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import Field

from .domain import ChatError, Model, User

router = APIRouter(prefix="/api/v1")

DEFAULT_VOICE = "vi-VN-HoaiMyNeural"
DEFAULT_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3"
_VOICE_RE = re.compile(r"^[A-Za-z0-9-]+$")


def require_user(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(HTTPBearer(auto_error=False))],
) -> User:
    return request.app.state.tokens.authenticate(credentials.credentials if credentials else "")


AuthenticatedUser = Annotated[User, Depends(require_user)]


class TtsRequest(Model):
    text: str = Field(min_length=1, max_length=2000)
    voice: str | None = Field(default=None, min_length=1, max_length=120)


class AzureTtsClient:
    """Client calling Azure AI Speech REST TTS to synthesize Vietnamese Neural voice audio."""

    def __init__(
        self,
        http: httpx.AsyncClient,
        *,
        subscription_key: str | None = None,
        region: str | None = None,
        default_voice: str | None = None,
        output_format: str | None = None,
        endpoint: str | None = None,
    ) -> None:
        self.http = http
        self.subscription_key = (
            os.getenv("AZURE_SPEECH_KEY", "") if subscription_key is None else subscription_key
        ).strip()
        self.region = (
            os.getenv("AZURE_SPEECH_REGION", "eastasia") if region is None else region
        ).strip()
        self.default_voice = (
            os.getenv("AZURE_SPEECH_VOICE", DEFAULT_VOICE) if default_voice is None else default_voice
        ).strip() or DEFAULT_VOICE
        self.output_format = (
            os.getenv("AZURE_SPEECH_OUTPUT_FORMAT", DEFAULT_OUTPUT_FORMAT)
            if output_format is None
            else output_format
        ).strip() or DEFAULT_OUTPUT_FORMAT
        raw_endpoint = os.getenv("AZURE_SPEECH_ENDPOINT", "") if endpoint is None else endpoint
        self.endpoint = raw_endpoint.strip()

    @property
    def is_configured(self) -> bool:
        return bool(self.subscription_key and (self.endpoint or self.region))

    def _target_url(self) -> str:
        if self.endpoint:
            return self.endpoint
        return f"https://{self.region}.tts.speech.microsoft.com/cognitiveservices/v1"

    @staticmethod
    def _build_ssml(text: str, voice: str) -> str:
        parts = voice.split("-")
        lang = f"{parts[0]}-{parts[1]}" if len(parts) >= 2 else "vi-VN"
        safe_text = escape(text)
        return (
            f"<speak version='1.0' xml:lang='{lang}'>"
            f"<voice xml:lang='{lang}' name='{voice}'>{safe_text}</voice>"
            "</speak>"
        )

    async def synthesize(self, text: str, voice: str | None = None) -> bytes:
        if not self.is_configured:
            raise ChatError("TTS_UNAVAILABLE", 503, "Chưa cấu hình khóa Azure Speech.")

        chosen_voice = (voice or self.default_voice).strip()
        if not _VOICE_RE.match(chosen_voice):
            raise ChatError("VALIDATION_ERROR", 422, "Tên giọng đọc không hợp lệ.")

        ssml = self._build_ssml(text, chosen_voice)
        try:
            async with asyncio.timeout(15.0):
                response = await self.http.post(
                    self._target_url(),
                    content=ssml.encode("utf-8"),
                    headers={
                        "Ocp-Apim-Subscription-Key": self.subscription_key,
                        "Content-Type": "application/ssml+xml",
                        "X-Microsoft-OutputFormat": self.output_format,
                        "User-Agent": "webchat-chat",
                    },
                )
            if response.status_code != 200 or not response.content:
                raise ChatError("TTS_UNAVAILABLE", 503, "Chưa đọc được văn bản bằng giọng nói, vui lòng thử lại sau.")
            return response.content
        except ChatError:
            raise
        except (httpx.HTTPError, TimeoutError):
            raise ChatError("TTS_UNAVAILABLE", 503, "Chưa đọc được văn bản bằng giọng nói, vui lòng thử lại sau.") from None


@router.post("/tts", operation_id="synthesizeSpeech")
async def synthesize_speech(request: Request, body: TtsRequest, user: AuthenticatedUser) -> Response:
    del user
    text = body.text.strip()
    if not text:
        raise ChatError("VALIDATION_ERROR", 422, "Nội dung cần đọc không được để trống.")
    tts_client: AzureTtsClient | None = getattr(request.app.state, "tts", None)
    if tts_client is None:
        raise ChatError("TTS_UNAVAILABLE", 503, "Dịch vụ đọc giọng nói chưa sẵn sàng.")
    audio = await tts_client.synthesize(text, voice=body.voice)
    return Response(content=audio, media_type="audio/mpeg", headers={"Cache-Control": "no-store"})
