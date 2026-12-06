from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.adapters.outbound.postgres_repository import (
    PostgresRefreshTokenRepository,
    PostgresUserRepository,
)
from app.adapters.outbound.security_adapter import JwtTokenAdapter, Pbkdf2PasswordHasher
from app.application.use_cases import (
    GetCurrentUserUseCase,
    GoogleOAuthUseCase,
    InternalGetUserUseCase,
    LoginUserUseCase,
    LogoutUseCase,
    LookupUserByUsernameUseCase,
    RefreshSessionUseCase,
    RegisterUserUseCase,
    RevokeTokensUseCase,
)
from app.config import Settings
from app.domain.models import DomainError, UserRecord
from app.domain.ports import (
    PasswordHasherPort,
    RefreshTokenRepositoryPort,
    TokenProviderPort,
    UserRepositoryPort,
)


def get_app_settings(request: Request) -> Settings:
    return request.app.state.settings


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    session_factory = request.app.state.session_factory
    async with session_factory() as session:
        yield session


def get_user_repository(
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> UserRepositoryPort:
    return PostgresUserRepository(session)


def get_refresh_token_repository(
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> RefreshTokenRepositoryPort:
    return PostgresRefreshTokenRepository(session)


def get_password_hasher() -> PasswordHasherPort:
    return Pbkdf2PasswordHasher()


def get_token_provider(
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> TokenProviderPort:
    return JwtTokenAdapter(settings)


def get_register_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
    hasher: Annotated[PasswordHasherPort, Depends(get_password_hasher)],
) -> RegisterUserUseCase:
    return RegisterUserUseCase(repo=repo, hasher=hasher)


def get_login_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
    hasher: Annotated[PasswordHasherPort, Depends(get_password_hasher)],
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
) -> LoginUserUseCase:
    return LoginUserUseCase(repo=repo, hasher=hasher, tokens=tokens, refresh_repo=refresh_repo)


def get_refresh_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
) -> RefreshSessionUseCase:
    return RefreshSessionUseCase(repo=repo, tokens=tokens, refresh_repo=refresh_repo)


def get_logout_use_case(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
) -> LogoutUseCase:
    return LogoutUseCase(tokens=tokens, refresh_repo=refresh_repo)


def get_revoke_use_case(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
) -> RevokeTokensUseCase:
    return RevokeTokensUseCase(tokens=tokens, refresh_repo=refresh_repo)


def get_google_oauth_use_case(
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> GoogleOAuthUseCase:
    return GoogleOAuthUseCase(enabled=settings.google_oauth_enabled)


def get_lookup_username_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
) -> LookupUserByUsernameUseCase:
    return LookupUserByUsernameUseCase(repo=repo)


def get_internal_user_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
) -> InternalGetUserUseCase:
    return InternalGetUserUseCase(repo=repo)


def _extract_bearer_token(authorization: str | None) -> str:
    if not authorization:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    return parts[1].strip()


async def get_current_user(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    authorization: Annotated[str | None, Header()] = None,
) -> UserRecord:
    token = _extract_bearer_token(authorization)
    use_case = GetCurrentUserUseCase(repo=repo, tokens=tokens)
    return await use_case.execute(token)


def require_service_token(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    authorization: Annotated[str | None, Header()] = None,
) -> dict:
    token = _extract_bearer_token(authorization)
    return tokens.verify_service_token(token)
