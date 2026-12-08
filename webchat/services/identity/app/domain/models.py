from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True, slots=True)
class UserRecord:
    id: str
    username: str
    password_hash: str
    display_name: str | None = None
    created_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class RefreshTokenRecord:
    id: str
    user_id: str
    family_id: str
    token_hash: str
    expires_at: datetime
    revoked_at: datetime | None = None
    replaced_by_id: str | None = None


@dataclass(frozen=True, slots=True)
class OutboxEventRecord:
    id: str
    event_type: str
    aggregate_id: str
    payload_json: str
    created_at: datetime
    published_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class OAuthFlowRecord:
    id: str
    state_hash: str
    code_verifier: str
    nonce: str
    expires_at: datetime
    consumed_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class GoogleUserInfo:
    sub: str
    email: str
    email_verified: bool
    name: str | None = None


@dataclass(frozen=True, slots=True)
class ErrorFieldDetail:
    field: str
    reason: str


class DomainError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        status_code: int,
        fields: list[ErrorFieldDetail] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.fields = fields
