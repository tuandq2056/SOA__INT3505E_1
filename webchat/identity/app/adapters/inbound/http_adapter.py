"""FastAPI inbound HTTP adapter for Identity (IDN1 & IDN2).

All external and internal callers (Web Frontend, Nginx Gateway, Social Service)
plug into Identity through this HTTP adapter, which delegates exclusively to
application use cases.
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, status

from app.application.use_cases import (
    GoogleOAuthUseCase,
    InternalGetUserUseCase,
    LoginUserUseCase,
    LookupUserByUsernameUseCase,
    RegisterUserUseCase,
)
from app.deps import (
    get_current_user,
    get_google_oauth_use_case,
    get_internal_user_use_case,
    get_login_use_case,
    get_lookup_username_use_case,
    get_register_use_case,
    require_service_token,
)
from app.domain.models import UserRecord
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


# ---------------------------------------------------------------------------
# IDN1: Registration, Password Login & Google OAuth Endpoints
# ---------------------------------------------------------------------------


@router.post(
    "/api/v1/auth/register",
    status_code=status.HTTP_201_CREATED,
    response_model=PublicUserSchema,
    tags=["Identity"],
)
async def register(
    body: CredentialsSchema,
    use_case: Annotated[RegisterUserUseCase, Depends(get_register_use_case)],
) -> PublicUserSchema:
    user = await use_case.execute(username=body.username, password=body.password)
    return PublicUserSchema(id=user.id, username=user.username)


@router.post(
    "/api/v1/auth/login",
    status_code=status.HTTP_200_OK,
    response_model=TokenResponseSchema,
    tags=["Identity"],
)
async def login(
    body: LoginRequestSchema,
    use_case: Annotated[LoginUserUseCase, Depends(get_login_use_case)],
) -> TokenResponseSchema:
    session = await use_case.execute(username=body.username, password=body.password)
    return TokenResponseSchema(
        access_token=session.access_token,
        token_type="Bearer",
        expires_in=session.expires_in,
        user=PublicUserSchema(id=session.user.id, username=session.user.username),
    )


@router.get("/api/v1/auth/google/start", tags=["Identity"])
async def google_start(
    use_case: Annotated[GoogleOAuthUseCase, Depends(get_google_oauth_use_case)],
) -> None:
    use_case.ensure_enabled()


@router.post("/api/v1/auth/google/exchange", tags=["Identity"])
async def google_exchange(
    use_case: Annotated[GoogleOAuthUseCase, Depends(get_google_oauth_use_case)],
) -> None:
    use_case.ensure_enabled()


# ---------------------------------------------------------------------------
# IDN2: Authenticated Profile, Username Lookup & Internal Service Lookup
# ---------------------------------------------------------------------------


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
    use_case: Annotated[LookupUserByUsernameUseCase, Depends(get_lookup_username_use_case)],
) -> PublicUserSchema:
    user = await use_case.execute(username)
    return PublicUserSchema(id=user.id, username=user.username)


@router.get(
    "/internal/v1/users/{user_id}",
    status_code=status.HTTP_200_OK,
    response_model=PublicUserSchema,
    tags=["Internal"],
)
async def internal_get_user(
    user_id: UUID,
    _: Annotated[dict, Depends(require_service_token)],
    use_case: Annotated[InternalGetUserUseCase, Depends(get_internal_user_use_case)],
) -> PublicUserSchema:
    user = await use_case.execute(str(user_id))
    return PublicUserSchema(id=user.id, username=user.username)
