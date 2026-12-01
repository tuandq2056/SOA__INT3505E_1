from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.deps import get_app_settings, get_current_user, get_db_session, require_service_token
from app.domain.models import DomainError, UserRecord
from app.domain.security import hash_password, issue_access_token, verify_password
from app.domain.validation import normalize_username, validate_password
from app.repository import UserRepository
from app.schemas import (
    CredentialsSchema,
    LoginRequestSchema,
    PublicUserSchema,
    TokenResponseSchema,
)

router = APIRouter()


@router.get("/healthz", tags=["Health"])
async def healthz() -> dict[str, str]:
    return {"status": "ok", "service": "identity"}


@router.post(
    "/api/v1/auth/register",
    status_code=status.HTTP_201_CREATED,
    response_model=PublicUserSchema,
    tags=["Identity"],
)
async def register(
    body: CredentialsSchema,
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> PublicUserSchema:
    username = normalize_username(body.username)
    password = validate_password(body.password)
    password_hash = hash_password(password)
    repo = UserRepository(session)
    user = await repo.create_user(username=username, password_hash=password_hash)
    return PublicUserSchema(id=user.id, username=user.username)


@router.post(
    "/api/v1/auth/login",
    status_code=status.HTTP_200_OK,
    response_model=TokenResponseSchema,
    tags=["Identity"],
)
async def login(
    body: LoginRequestSchema,
    settings: Annotated[Settings, Depends(get_app_settings)],
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> TokenResponseSchema:
    repo = UserRepository(session)
    user = await repo.get_by_username(body.username)
    if user is None or not verify_password(body.password, user.password_hash):
        raise DomainError(
            code="INVALID_CREDENTIALS",
            message="Sai tên đăng nhập hoặc mật khẩu.",
            status_code=401,
        )

    token = issue_access_token(
        user_id=user.id,
        username=user.username,
        secret=settings.jwt_secret,
        issuer=settings.jwt_issuer,
        ttl_seconds=settings.token_ttl_seconds,
    )
    return TokenResponseSchema(
        access_token=token,
        token_type="Bearer",
        expires_in=settings.token_ttl_seconds,
        user=PublicUserSchema(id=user.id, username=user.username),
    )


@router.get(
    "/api/v1/users/me",
    status_code=status.HTTP_200_OK,
    response_model=PublicUserSchema,
    tags=["Identity"],
)
async def get_me(
    current_user: Annotated[UserRecord, Depends(get_current_user)],
) -> PublicUserSchema:
    return PublicUserSchema(id=current_user.id, username=current_user.username)


@router.get(
    "/api/v1/users/by-username/{username}",
    status_code=status.HTTP_200_OK,
    response_model=PublicUserSchema,
    tags=["Identity"],
)
async def get_user_by_username(
    username: Annotated[str, Path(min_length=3, max_length=32)],
    _: Annotated[UserRecord, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> PublicUserSchema:
    repo = UserRepository(session)
    user = await repo.get_by_username(username)
    if user is None:
        raise DomainError(
            code="USER_NOT_FOUND",
            message="Không tìm thấy người dùng.",
            status_code=404,
        )
    return PublicUserSchema(id=user.id, username=user.username)


@router.get("/api/v1/auth/google/start", tags=["Identity"])
async def google_start(
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> None:
    if not settings.google_oauth_enabled:
        raise DomainError(
            code="GOOGLE_DISABLED",
            message="Đăng nhập Google chưa được bật.",
            status_code=501,
        )
    raise DomainError(
        code="GOOGLE_DISABLED",
        message="Đăng nhập Google chưa được bật.",
        status_code=501,
    )


@router.post("/api/v1/auth/google/exchange", tags=["Identity"])
async def google_exchange(
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> None:
    if not settings.google_oauth_enabled:
        raise DomainError(
            code="GOOGLE_DISABLED",
            message="Đăng nhập Google chưa được bật.",
            status_code=501,
        )
    raise DomainError(
        code="GOOGLE_DISABLED",
        message="Đăng nhập Google chưa được bật.",
        status_code=501,
    )


@router.get(
    "/internal/v1/users/{user_id}",
    status_code=status.HTTP_200_OK,
    response_model=PublicUserSchema,
    tags=["Internal"],
)
async def internal_get_user(
    user_id: UUID,
    _: Annotated[dict, Depends(require_service_token)],
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> PublicUserSchema:
    repo = UserRepository(session)
    user = await repo.get_by_id(str(user_id))
    if user is None:
        raise DomainError(
            code="USER_NOT_FOUND",
            message="Không tìm thấy người dùng.",
            status_code=404,
        )
    return PublicUserSchema(id=user.id, username=user.username)
