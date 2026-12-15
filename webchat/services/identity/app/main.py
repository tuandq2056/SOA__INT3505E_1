import asyncio
import logging
import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.routing import Match, Route
from starlette.types import ASGIApp

from app.config import Settings, get_settings
from app.db import Base, create_engine_and_sessionmaker
from app.domain.models import DomainError
from app.models import UserModel  # noqa: F401
from app.routes import router
from app.schemas import ErrorBodySchema, ErrorFieldSchema, ErrorResponseSchema


def _resolve_request_id(raw: str | None) -> str:
    if raw:
        try:
            return str(uuid.UUID(raw))
        except ValueError:
            pass
    return str(uuid.uuid4())


def _error_response(
    request_id: str,
    status_code: int,
    code: str,
    message: str,
    fields: list[ErrorFieldSchema] | None = None,
) -> JSONResponse:
    payload = ErrorResponseSchema(
        request_id=request_id,
        error=ErrorBodySchema(code=code, message=message, fields=fields),
    )
    return JSONResponse(
        status_code=status_code,
        content=payload.model_dump(exclude_none=True),
        headers={"X-Request-ID": request_id},
    )


if not logging.getLogger().handlers:
    logging.basicConfig(
        level=os.getenv("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s [identity] %(name)s %(message)s",
    )

_http_logger = logging.getLogger("identity.http")


class RequestIdMiddleware(BaseHTTPMiddleware):
    """Attach a request_id to every request, log it, and echo X-Request-ID."""

    def __init__(self, app: ASGIApp) -> None:
        super().__init__(app)

    async def dispatch(self, request: Request, call_next):
        request_id = _resolve_request_id(request.headers.get("X-Request-ID"))
        request.state.request_id = request_id
        try:
            response = await call_next(request)
        except Exception:
            _http_logger.exception(
                "Unhandled request error (request_id=%s method=%s path=%s)",
                request_id,
                request.method,
                request.url.path,
            )
            raise
        response.headers["X-Request-ID"] = request_id
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        if request.url.path.startswith("/api/v1/auth/"):
            response.headers.setdefault("Cache-Control", "no-store")
            response.headers.setdefault("Pragma", "no-cache")
        log_fn = _http_logger.debug if request.url.path == "/healthz" else (
            _http_logger.warning if response.status_code >= 400 else _http_logger.info
        )
        log_fn(
            "request_id=%s method=%s path=%s status=%s",
            request_id,
            request.method,
            request.url.path,
            response.status_code,
        )
        return response


def create_app(settings: Settings | None = None) -> FastAPI:
    resolved_settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine, session_factory = create_engine_and_sessionmaker(
            resolved_settings.database_url,
            pool_size=resolved_settings.db_pool_size,
            max_overflow=resolved_settings.db_max_overflow,
            pool_recycle=resolved_settings.db_pool_recycle,
            command_timeout=resolved_settings.db_command_timeout,
        )
        app.state.settings = resolved_settings
        app.state.engine = engine
        app.state.session_factory = session_factory
        if resolved_settings.auto_create_tables:
            async with engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)

        from app.adapters.outbound.redis_adapter import (
            InMemoryLoginRateLimiter,
            InMemorySessionRevocationStore,
        )

        relay_task: asyncio.Task[None] | None = None
        broker = None
        revocation_store = None
        rate_limiter = None
        if resolved_settings.redis_url:
            from app.adapters.outbound.postgres_repository import PostgresOutboxRepository
            from app.adapters.outbound.redis_adapter import (
                RedisEventBroker,
                RedisLoginRateLimiter,
                RedisSessionRevocationStore,
            )
            from app.application.use_cases import DispatchOutboxUseCase

            broker = RedisEventBroker(resolved_settings.redis_url)
            revocation_store = RedisSessionRevocationStore(resolved_settings.redis_url)
            rate_limiter = RedisLoginRateLimiter(resolved_settings.redis_url)
            app.state.session_revocation = revocation_store
            app.state.login_rate_limiter = rate_limiter
            relay_logger = logging.getLogger("identity.outbox")

            async def _relay_loop() -> None:
                interval = max(0.1, resolved_settings.outbox_poll_interval_seconds)
                while True:
                    try:
                        async with session_factory() as session:
                            use_case = DispatchOutboxUseCase(
                                outbox_repo=PostgresOutboxRepository(session),
                                broker=broker,
                            )
                            dispatched = await use_case.execute(batch_size=100)
                        if dispatched >= 100:
                            continue
                    except Exception:
                        relay_logger.exception("Identity outbox relay iteration failed")
                    await asyncio.sleep(interval)

            relay_task = asyncio.create_task(_relay_loop())
        else:
            app.state.session_revocation = InMemorySessionRevocationStore()
            app.state.login_rate_limiter = InMemoryLoginRateLimiter()

        try:
            yield
        finally:
            if relay_task is not None:
                relay_task.cancel()
                with suppress(asyncio.CancelledError):
                    await relay_task
            if broker is not None:
                await broker.close()
            if revocation_store is not None:
                await revocation_store.close()
            if rate_limiter is not None:
                await rate_limiter.close()
            await engine.dispose()

    app = FastAPI(title="WebChat Identity Service", version="0.1.0", lifespan=lifespan)
    app.add_middleware(RequestIdMiddleware)

    @app.exception_handler(DomainError)
    async def domain_error_handler(request: Request, exc: DomainError) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid.uuid4()))
        fields = (
            [ErrorFieldSchema(field=f.field, reason=f.reason) for f in exc.fields]
            if exc.fields
            else None
        )
        response = _error_response(request_id, exc.status_code, exc.code, exc.message, fields)
        if exc.code == "OAUTH_STATE_INVALID":
            response.delete_cookie(
                key="wc_google_flow",
                path="/api/v1/auth/google",
                httponly=True,
                secure=resolved_settings.google_cookie_secure,
                samesite="lax",
            )
        elif exc.code == "RATE_LIMITED":
            response.headers["Retry-After"] = str(max(1, resolved_settings.login_window_seconds))
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid.uuid4()))
        fields = [
            ErrorFieldSchema(
                field=".".join(
                    str(part) for part in err["loc"] if part not in ("body", "path", "query")
                ),
                reason=err["type"],
            )
            for err in exc.errors()
        ]
        return _error_response(
            request_id,
            422,
            "VALIDATION_ERROR",
            "Dữ liệu không hợp lệ.",
            fields,
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid.uuid4()))
        status_code = 422 if exc.status_code == 400 else exc.status_code
        code = "NOT_FOUND" if status_code == 404 else "VALIDATION_ERROR"
        if status_code == 404:
            message = "Không tìm thấy đường dẫn."
        elif exc.status_code == 400:
            message = "Dữ liệu không hợp lệ."
        else:
            message = str(exc.detail or "Yêu cầu không hợp lệ.")
        response = _error_response(request_id, status_code, code, message)
        if exc.headers:
            for key, value in exc.headers.items():
                response.headers.setdefault(key, value)
        if status_code == 405:
            # Starlette supplies only the first route's methods for a shared path.
            methods = {
                method
                for route in router.routes
                if isinstance(route, Route) and route.matches(request.scope)[0] == Match.PARTIAL
                for method in route.methods or ()
            }
            if methods:
                response.headers["Allow"] = ", ".join(sorted(methods))
        return response

    @app.exception_handler(SQLAlchemyError)
    async def database_error_handler(request: Request, exc: SQLAlchemyError) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid.uuid4()))
        _http_logger.error("Database unavailable (request_id=%s)", request_id, exc_info=exc)
        return _error_response(
            request_id,
            503,
            "IDENTITY_UNAVAILABLE",
            "Dịch vụ xác thực tạm thời gián đoạn.",
        )

    @app.exception_handler(Exception)
    async def unhandled_error_handler(request: Request, exc: Exception) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid.uuid4()))
        return _error_response(
            request_id,
            500,
            "INTERNAL_ERROR",
            "Lỗi hệ thống.",
        )

    app.include_router(router)
    return app
