import asyncio
import os
from contextlib import asynccontextmanager, suppress
from uuid import uuid4

import asyncpg
import httpx
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from .domain import ChatError, unavailable
from .media import Objects, router
from .postgres import Postgres, relay
from .security import SocialPermissions, Tokens
from .socket import Rooms, chat_socket


@asynccontextmanager
async def lifespan(app):
    state = app.state
    state.tokens = Tokens()
    state.objects = Objects()
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1, max_size=12, command_timeout=5) as pool:
        async with httpx.AsyncClient(base_url=os.environ["SOCIAL_BASE_URL"], timeout=1.5, trust_env=False) as http:
            state.permissions = SocialPermissions(http, state.tokens)
            state.store = Postgres(pool)
            state.rooms = Rooms()
            state.wake = asyncio.Event()
            worker = asyncio.create_task(relay(state.store, state.rooms.publish, state.wake))
            try:
                yield
            finally:
                worker.cancel()
                with suppress(asyncio.CancelledError):
                    await worker


app = FastAPI(title="WebChat Chat", lifespan=lifespan)
app.include_router(router)
app.add_api_websocket_route("/ws/v1/chat", chat_socket)


@app.get("/health/ready")
async def ready():
    await app.state.store.pool.fetchval("SELECT 1 FROM chat.outbox LIMIT 1")
    return {"status": "ready"}


@app.exception_handler(ChatError)
async def error_response(request: Request, error: ChatError):
    return JSONResponse({"request_id": str(uuid4()), "error": {"code": error.code, "message": str(error)}},
                        status_code=error.status)


@app.exception_handler(RequestValidationError)
async def invalid_request(request, error):
    return await error_response(request, ChatError("VALIDATION_ERROR", 422, "Invalid request parameters."))


@app.exception_handler(HTTPException)
async def invalid_http(request, error):
    if error.status_code == 400:
        return await invalid_request(request, error)
    return await error_response(request, ChatError("NOT_FOUND", error.status_code, str(error.detail)))


@app.exception_handler(asyncpg.PostgresError)
@app.exception_handler(OSError)
@app.exception_handler(TimeoutError)
async def storage_error(request, error):
    return await error_response(request, unavailable())
