from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class CredentialsSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    username: str
    password: str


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


class TokenResponseSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    access_token: str
    token_type: Literal["Bearer"] = "Bearer"
    expires_in: int
    user: PublicUserSchema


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
