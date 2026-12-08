from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.adapters.outbound.google_oauth_adapter import HttpGoogleOAuthClient
from app.adapters.outbound.postgres_repository import (
    PostgresOAuthFlowRepository,
    PostgresOAuthIdentityRepository,
    PostgresRefreshTokenRepository,
    PostgresUserRepository,
)
from app.adapters.outbound.redis_adapter import (
    InMemoryLoginRateLimiter,
    InMemorySessionRevocationStore,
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
    UpdateProfileUseCase,
)
from app.config import Settings
from app.domain.models import DomainError, UserRecord
from app.domain.ports import (
    GoogleOAuthClientPort,
    LoginRateLimiterPort,
    OAuthFlowRepositoryPort,
    OAuthIdentityRepositoryPort,
    PasswordHasherPort,
    RefreshTokenRepositoryPort,
    SessionRevocationPort,
    TokenProviderPort,
    UserRepositoryPort,
)

_FALLBACK_REVOCATION_STORE = InMemorySessionRevocationStore()
_FALLBACK_LOGIN_RATE_LIMITER = InMemoryLoginRateLimiter()


def get_app_settings(request: Request) -> Settings:
    return request.app.state.settings


def get_session_revocation_store(request: Request) -> SessionRevocationPort:
    store = getattr(request.app.state, "session_revocation", None)
    return store if store is not None else _FALLBACK_REVOCATION_STORE


def get_login_rate_limiter(request: Request) -> LoginRateLimiterPort:
    limiter = getattr(request.app.state, "login_rate_limiter", None)
    return limiter if limiter is not None else _FALLBACK_LOGIN_RATE_LIMITER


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
    rate_limiter: Annotated[LoginRateLimiterPort, Depends(get_login_rate_limiter)],
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> LoginUserUseCase:
    return LoginUserUseCase(
        repo=repo,
        hasher=hasher,
        tokens=tokens,
        refresh_repo=refresh_repo,
        rate_limiter=rate_limiter,
        max_attempts=settings.login_max_attempts,
        window_seconds=settings.login_window_seconds,
    )


def get_refresh_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
) -> RefreshSessionUseCase:
    return RefreshSessionUseCase(repo=repo, tokens=tokens, refresh_repo=refresh_repo)


def get_logout_use_case(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
    revocation_store: Annotated[SessionRevocationPort, Depends(get_session_revocation_store)],
) -> LogoutUseCase:
    return LogoutUseCase(
        tokens=tokens,
        refresh_repo=refresh_repo,
        revocation_store=revocation_store,
    )


def get_revoke_use_case(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
    revocation_store: Annotated[SessionRevocationPort, Depends(get_session_revocation_store)],
) -> RevokeTokensUseCase:
    return RevokeTokensUseCase(
        tokens=tokens,
        refresh_repo=refresh_repo,
        revocation_store=revocation_store,
    )


def get_oauth_flow_repository(
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> OAuthFlowRepositoryPort:
    return PostgresOAuthFlowRepository(session)


def get_oauth_identity_repository(
    session: Annotated[AsyncSession, Depends(get_db_session)],
) -> OAuthIdentityRepositoryPort:
    return PostgresOAuthIdentityRepository(session)


def get_google_oauth_client(
    request: Request,
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> GoogleOAuthClientPort | None:
    override = getattr(request.app.state, "google_oauth_client", None)
    if override is not None:
        return override
    if (
        not settings.google_oauth_enabled
        or not settings.google_client_id
        or not settings.google_client_secret
    ):
        return None
    return HttpGoogleOAuthClient(
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        redirect_uri=settings.google_redirect_uri,
    )


def get_google_oauth_use_case(
    settings: Annotated[Settings, Depends(get_app_settings)],
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    refresh_repo: Annotated[RefreshTokenRepositoryPort, Depends(get_refresh_token_repository)],
    flow_repo: Annotated[OAuthFlowRepositoryPort, Depends(get_oauth_flow_repository)],
    oauth_identity_repo: Annotated[
        OAuthIdentityRepositoryPort, Depends(get_oauth_identity_repository)
    ],
    google_client: Annotated[GoogleOAuthClientPort | None, Depends(get_google_oauth_client)],
) -> GoogleOAuthUseCase:
    return GoogleOAuthUseCase(
        enabled=settings.google_oauth_enabled,
        cookie_secret=settings.jwt_secret,
        flow_repo=flow_repo,
        oauth_identity_repo=oauth_identity_repo,
        google_client=google_client,
        tokens=tokens,
        refresh_repo=refresh_repo,
    )


def get_lookup_username_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
) -> LookupUserByUsernameUseCase:
    return LookupUserByUsernameUseCase(repo=repo)


def get_internal_user_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
) -> InternalGetUserUseCase:
    return InternalGetUserUseCase(repo=repo)


def get_update_profile_use_case(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
) -> UpdateProfileUseCase:
    return UpdateProfileUseCase(repo=repo)


def _extract_bearer_token(authorization: str | None) -> str:
    if not authorization:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
    return parts[1].strip()


def extract_optional_bearer_token(
    authorization: Annotated[str | None, Header()] = None,
) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        return None
    return parts[1].strip()


async def get_current_user(
    repo: Annotated[UserRepositoryPort, Depends(get_user_repository)],
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    revocation_store: Annotated[SessionRevocationPort, Depends(get_session_revocation_store)],
    authorization: Annotated[str | None, Header()] = None,
) -> UserRecord:
    token = _extract_bearer_token(authorization)
    use_case = GetCurrentUserUseCase(
        repo=repo,
        tokens=tokens,
        revocation_store=revocation_store,
    )
    return await use_case.execute(token)


def get_current_user_token_claims(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    authorization: Annotated[str | None, Header()] = None,
) -> dict:
    token = _extract_bearer_token(authorization)
    return tokens.verify_user_token(token)


def require_service_token(
    tokens: Annotated[TokenProviderPort, Depends(get_token_provider)],
    authorization: Annotated[str | None, Header()] = None,
) -> dict:
    token = _extract_bearer_token(authorization)
    return tokens.verify_service_token(token)
