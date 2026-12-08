import asyncio
import os
from contextlib import asynccontextmanager

import asyncpg
import httpx
from fastapi import FastAPI, Request

from .error_handlers import register_error_handlers
from .history import router as history_router
from .media import Objects, clean_pending, router as media_router
from .postgres import Postgres, relay
from .read_state import router as read_state_router
from .security import SocialPermissions, Tokens
from .socket import Rooms, chat_socket
from .summary import OllamaSummarizer, router as summary_router
from .transcription import VoiceTranscriber
from .tts import AzureTtsClient, router as tts_router


@asynccontextmanager
async def lifespan(app):
    state = app.state
    state.tokens = Tokens()
    state.objects = Objects()
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1, max_size=12, command_timeout=5) as pool:
        async with (
            httpx.AsyncClient(base_url=os.environ["SOCIAL_BASE_URL"], timeout=1.5, trust_env=False) as http,
            httpx.AsyncClient(base_url=os.getenv("OLLAMA_BASE_URL", "http://127.0.0.1:11434"),
                              timeout=httpx.Timeout(600, connect=5), trust_env=False) as ollama,
            httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0), trust_env=False) as tts_http,
        ):
            state.permissions = SocialPermissions(http, state.tokens)
            state.summarizer = OllamaSummarizer(ollama, os.getenv("OLLAMA_MODEL", "qwen3:4b-instruct"),
                                                int(os.getenv("OLLAMA_NUM_THREADS", "4")))
            state.tts = AzureTtsClient(tts_http)
            state.store = Postgres(pool)
            state.transcriber = VoiceTranscriber(pool, state.objects)
            state.rooms = Rooms()
            state.wake = asyncio.Event()
            worker = asyncio.create_task(relay(state.store, state.rooms.publish, state.wake))
            cleaner = asyncio.create_task(clean_pending(pool, state.objects))
            try:
                yield
            finally:
                worker.cancel()
                cleaner.cancel()
                await asyncio.gather(worker, cleaner, return_exceptions=True)


async def ready(request: Request):
    await request.app.state.store.pool.fetchval("SELECT 1 FROM chat.outbox LIMIT 1")
    return {"status": "ready"}


def create_app() -> FastAPI:
    app = FastAPI(title="WebChat Chat", lifespan=lifespan)
    app.include_router(media_router)
    app.include_router(history_router)
    app.include_router(read_state_router)
    app.include_router(summary_router)
    app.include_router(tts_router)
    app.add_api_websocket_route("/ws/v1/chat", chat_socket)
    app.add_api_route("/health/ready", ready, methods=["GET"])
    register_error_handlers(app)
    return app


app = create_app()
