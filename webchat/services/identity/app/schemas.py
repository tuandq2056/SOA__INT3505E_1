from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator

from app.domain.models import DomainError
from app.domain.validation import validate_display_name


def _check_display_name_payload(value: object, *, allow_none: bool) -> str | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError("display_name cannot be null")
    if not isinstance(value, str):
        raise ValueError("display_name must be a string")
    try:
        return validate_display_name(value)
    except DomainError as exc:
        raise ValueError(exc.message) from exc


class CredentialsSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    username: str
    password: str
    display_name: str | None = None

    @field_validator("display_name", mode="before")
    @classmethod
    def _validate_optional_display_name(cls, value: object) -> str | None:
        return _check_display_name_payload(value, allow_none=True)


class LoginRequestSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    username: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=128)


class GoogleExchangeSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    state: str


class PublicUserSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    username: str


class PublicUserV2Schema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    username: str
    display_name: str
    auth_provider: Literal["local", "google"]
    created_at: str


class UpdateProfileV2Schema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str

    @field_validator("display_name", mode="before")
    @classmethod
    def _validate_display_name(cls, value: object) -> str:
        checked = _check_display_name_payload(value, allow_none=False)
        assert checked is not None
        return checked


class TokenResponseSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    access_token: str
    token_type: Literal["Bearer"] = "Bearer"
    expires_in: int
    refresh_token: str | None = None
    refresh_expires_in: int | None = None
    user: PublicUserSchema


class RefreshRequestSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    refresh_token: str = Field(min_length=16, max_length=512)


class RevokeRequestSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    refresh_token: str | None = Field(default=None, min_length=16, max_length=512)
    revoke_all: StrictBool = False

    @field_validator("refresh_token", mode="before")
    @classmethod
    def _reject_explicit_null_refresh_token(cls, value: object) -> object:
        if value is None:
            raise ValueError("refresh_token cannot be null; omit the field instead")
        return value


class RevokeResponseSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    revoked: int


class ErrorFieldSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    field: str
    reason: str


class ErrorBodySchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    message: str
    fields: list[ErrorFieldSchema] | None = None
    related_id: str | None = None


class ErrorResponseSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: str
    error: ErrorBodySchema
