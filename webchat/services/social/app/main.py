import os
import uuid
from contextlib import asynccontextmanager

import asyncpg
import httpx
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from .domain import SocialError, unavailable
from .postgres import Postgres
from .routes import internal, public
from .security import Identity, Tokens


@asynccontextmanager
async def lifespan(app):
    pool = await asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1, max_size=12, command_timeout=5)
    http = httpx.AsyncClient(base_url=os.environ["IDENTITY_BASE_URL"], timeout=1.5, trust_env=False)
    tokens = Tokens()

    app.state.tokens = tokens
    app.state.store = Postgres(pool)
    app.state.identity = Identity(http, tokens)

    yield

    await http.aclose()
    await pool.close()


app = FastAPI(title="WebChat Social", lifespan=lifespan)
app.include_router(public)
app.include_router(internal)


@app.get("/health/ready")
async def ready():
    await app.state.store.pool.fetchval("SELECT 1 FROM social.users LIMIT 1")
    return {"status": "ready"}


def error_json(error):
    body = {
        "request_id": str(uuid.uuid4()),
        "error": error.body(),
    }
    return JSONResponse(body, status_code=error.status)


@app.exception_handler(SocialError)
async def handle_social_error(request: Request, error: SocialError):
    return error_json(error)


@app.exception_handler(RequestValidationError)
async def handle_validation_error(request: Request, error: RequestValidationError):
    fields = []
    for problem in error.errors():
        location = problem["loc"]
        if len(location) > 1:
            parts = []
            for part in location[1:]:
                parts.append(str(part))
            field = ".".join(parts)
        else:
            field = str(location[0])
        fields.append({"field": field, "reason": problem["msg"]})

    return error_json(SocialError("VALIDATION_ERROR", 422, "Dữ liệu gửi lên không hợp lệ.", fields=fields))


@app.exception_handler(HTTPException)
async def handle_http_error(request: Request, error: HTTPException):
    if error.status_code == 400:
        return error_json(SocialError("VALIDATION_ERROR", 422, "Dữ liệu gửi lên không hợp lệ."))
    return error_json(SocialError("NOT_FOUND", error.status_code, "Không tìm thấy đường dẫn."))


@app.exception_handler(asyncpg.PostgresError)
async def handle_database_error(request: Request, error):
    return error_json(unavailable())


@app.exception_handler(OSError)
async def handle_connection_error(request: Request, error):
    return error_json(unavailable())
