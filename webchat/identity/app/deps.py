from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.domain.models import DomainError, UserRecord
from app.domain.security import verify_jwt
from app.repository import UserRepository


def get_app_settings(request: Request) -> Settings:
    return request.app.state.settings


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    session_factory = request.app.state.session_factory
    async with session_factory() as session:
        yield session


def _extract_bearer_token(authorization: str | None) -> str:
    if not authorization:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    return parts[1].strip()


async def get_current_user(
    settings: Annotated[Settings, Depends(get_app_settings)],
    session: Annotated[AsyncSession, Depends(get_db_session)],
    authorization: Annotated[str | None, Header()] = None,
) -> UserRecord:
    token = _extract_bearer_token(authorization)
    payload = verify_jwt(
        token,
        secret=settings.jwt_secret,
        expected_audience="webchat",
        expected_issuer=settings.jwt_issuer,
    )
    user_id = str(payload["sub"])
    repo = UserRepository(session)
    user = await repo.get_by_id(user_id)
    if user is None:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    return user


def require_service_token(
    settings: Annotated[Settings, Depends(get_app_settings)],
    authorization: Annotated[str | None, Header()] = None,
) -> dict:
    token = _extract_bearer_token(authorization)
    return verify_jwt(
        token,
        secret=settings.service_jwt_secret,
        expected_audience="identity-internal",
        expected_issuer=None,
        wrong_audience_status=403,
        wrong_audience_code="SERVICE_FORBIDDEN",
        wrong_audience_message="Không có quyền truy cập dịch vụ nội bộ.",
    )
