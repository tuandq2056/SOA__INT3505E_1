"""FastAPI inbound HTTP adapter for Identity (IDN1 & IDN2).

All external and internal callers (Web Frontend, Nginx Gateway, Social Service)
plug into Identity through this HTTP adapter, which delegates exclusively to
application use cases.
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, Request, status
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import ValidationError

from app.application.use_cases import (
    AuthSession,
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
from app.deps import (
    extract_optional_bearer_token,
    get_app_settings,
    get_current_user,
    get_current_user_token_claims,
    get_google_oauth_use_case,
    get_internal_user_use_case,
    get_login_use_case,
    get_logout_use_case,
    get_lookup_username_use_case,
    get_refresh_use_case,
    get_register_use_case,
    get_revoke_use_case,
    require_service_token,
)
from app.domain.models import DomainError, ErrorFieldDetail, UserRecord
from app.schemas import (
    CredentialsSchema,
    GoogleExchangeSchema,
    LoginRequestSchema,
    PublicUserSchema,
    RefreshRequestSchema,
    RevokeRequestSchema,
    RevokeResponseSchema,
    TokenResponseSchema,
)

router = APIRouter()


def _session_to_response(session: AuthSession) -> TokenResponseSchema:
    return TokenResponseSchema(
        access_token=session.access_token,
        token_type="Bearer",
        expires_in=session.expires_in,
        refresh_token=session.refresh_token,
        refresh_expires_in=session.refresh_expires_in,
        user=PublicUserSchema(id=session.user.id, username=session.user.username),
    )


@router.get("/healthz", tags=["Health"])
async def healthz() -> dict[str, str]:
    return {"status": "ok", "service": "identity"}


# ---------------------------------------------------------------------------
# IDN1: Registration, Password Login, Refresh/Revoke & Google OAuth Endpoints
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
    response_model_exclude_none=True,
    tags=["Identity"],
)
async def login(
    request: Request,
    body: LoginRequestSchema,
    use_case: Annotated[LoginUserUseCase, Depends(get_login_use_case)],
) -> TokenResponseSchema:
    client_ip = request.client.host if request.client else "unknown"
    session = await use_case.execute(
        username=body.username,
        password=body.password,
        client_ip=client_ip,
    )
    return _session_to_response(session)


@router.post(
    "/api/v1/auth/refresh",
    status_code=status.HTTP_200_OK,
    response_model=TokenResponseSchema,
    response_model_exclude_none=True,
    tags=["Identity"],
)
async def refresh_token(
    body: RefreshRequestSchema,
    use_case: Annotated[RefreshSessionUseCase, Depends(get_refresh_use_case)],
) -> TokenResponseSchema:
    session = await use_case.execute(body.refresh_token)
    return _session_to_response(session)


@router.post(
    "/api/v1/auth/logout",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Identity"],
)
async def logout(
    body: RefreshRequestSchema,
    use_case: Annotated[LogoutUseCase, Depends(get_logout_use_case)],
    access_token: Annotated[str | None, Depends(extract_optional_bearer_token)] = None,
) -> None:
    await use_case.execute(body.refresh_token, access_token=access_token)


@router.post(
    "/api/v1/auth/revoke",
    status_code=status.HTTP_200_OK,
    response_model=RevokeResponseSchema,
    tags=["Identity"],
)
async def revoke_tokens(
    body: RevokeRequestSchema,
    current_user: Annotated[UserRecord, Depends(get_current_user)],
    token_claims: Annotated[dict, Depends(get_current_user_token_claims)],
    use_case: Annotated[RevokeTokensUseCase, Depends(get_revoke_use_case)],
) -> RevokeResponseSchema:
    revoked = await use_case.execute(
        user_id=current_user.id,
        refresh_token=body.refresh_token,
        revoke_all=body.revoke_all,
        access_jti=token_claims.get("jti") if isinstance(token_claims.get("jti"), str) else None,
        access_exp=token_claims.get("exp") if isinstance(token_claims.get("exp"), int) else None,
    )
    return RevokeResponseSchema(revoked=revoked)


@router.get("/api/v1/auth/google/start", tags=["Identity"])
async def google_start(
    use_case: Annotated[GoogleOAuthUseCase, Depends(get_google_oauth_use_case)],
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> RedirectResponse:
    authorize_url, flow_cookie = await use_case.start_flow()
    response = RedirectResponse(url=authorize_url, status_code=status.HTTP_302_FOUND)
    response.set_cookie(
        key="wc_google_flow",
        value=flow_cookie,
        max_age=300,
        path="/api/v1/auth/google",
        httponly=True,
        secure=settings.google_cookie_secure,
        samesite="lax",
    )
    return response


@router.post(
    "/api/v1/auth/google/exchange",
    status_code=status.HTTP_200_OK,
    response_model=TokenResponseSchema,
    tags=["Identity"],
)
async def google_exchange(
    request: Request,
    use_case: Annotated[GoogleOAuthUseCase, Depends(get_google_oauth_use_case)],
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> JSONResponse:
    # Contract requires checking feature flag before reading/parsing the request body.
    use_case.ensure_enabled()
    try:
        raw_body = await request.json()
        parsed = GoogleExchangeSchema.model_validate(raw_body)
    except ValueError as exc:
        raise DomainError("VALIDATION_ERROR", "Dữ liệu không hợp lệ.", 422) from exc
    except ValidationError as exc:
        fields = [
            ErrorFieldDetail(
                field=".".join(str(part) for part in err["loc"]),
                reason=err["type"],
            )
            for err in exc.errors()
        ]
        raise DomainError("VALIDATION_ERROR", "Dữ liệu không hợp lệ.", 422, fields=fields) from exc

    session = await use_case.exchange_code(
        code=parsed.code,
        state=parsed.state,
        cookie_value=request.cookies.get("wc_google_flow"),
    )
    response = JSONResponse(
        content=_session_to_response(session).model_dump(exclude_none=True),
        status_code=status.HTTP_200_OK,
    )
    response.delete_cookie(
        key="wc_google_flow",
        path="/api/v1/auth/google",
        httponly=True,
        secure=settings.google_cookie_secure,
        samesite="lax",
    )
    return response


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
