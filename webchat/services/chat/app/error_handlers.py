import logging
from uuid import uuid4

import asyncpg
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from .domain import ChatError, unavailable


def error_response(error: ChatError, *, headers=None, request_id=None):
    return JSONResponse(
        {"request_id": request_id or str(uuid4()), "error": {"code": error.code, "message": str(error)}},
        status_code=error.status,
        headers=headers,
    )


async def chat_error(request: Request, error: ChatError):
    return error_response(error)


async def invalid_request(request: Request, error: RequestValidationError):
    return error_response(ChatError("VALIDATION_ERROR", 422, "Invalid request parameters."))


async def invalid_http(request: Request, error: HTTPException):
    if error.status_code == 400:
        return error_response(ChatError("VALIDATION_ERROR", 422, "Invalid request parameters."), headers=error.headers)
    return error_response(ChatError("NOT_FOUND", error.status_code, str(error.detail)), headers=error.headers)


async def storage_error(request: Request, error: Exception):
    return error_response(unavailable())


async def unexpected_error(request: Request, error: Exception):
    request_id = str(uuid4())
    logging.getLogger(__name__).error("Unhandled HTTP error (request_id=%s)", request_id, exc_info=error)
    return error_response(ChatError("INTERNAL_ERROR", 500, "Internal server error."), request_id=request_id)


def register_error_handlers(app: FastAPI):
    app.add_exception_handler(ChatError, chat_error)
    app.add_exception_handler(RequestValidationError, invalid_request)
    app.add_exception_handler(HTTPException, invalid_http)
    app.add_exception_handler(asyncpg.PostgresError, storage_error)
    app.add_exception_handler(OSError, storage_error)
    app.add_exception_handler(Exception, unexpected_error)
