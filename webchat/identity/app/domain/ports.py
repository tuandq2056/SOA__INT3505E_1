"""Pure domain ports for the Identity service (ADR 0001 Hexagonal Architecture)."""

from typing import Any, Protocol

from app.domain.models import UserRecord


class UserRepositoryPort(Protocol):
    """Outbound port for user persistence operations."""

    async def create_user(self, username: str, password_hash: str) -> UserRecord: ...

    async def get_by_username(self, username: str) -> UserRecord | None: ...

    async def get_by_id(self, user_id: str) -> UserRecord | None: ...


class PasswordHasherPort(Protocol):
    """Outbound port for password hashing and verification."""

    def hash_password(self, password: str) -> str: ...

    def verify_password(self, password: str, password_hash: str) -> bool: ...


class TokenProviderPort(Protocol):
    """Outbound port for issuing and verifying user/service JWTs."""

    @property
    def token_ttl_seconds(self) -> int: ...

    def issue_user_token(self, user_id: str, username: str) -> str: ...

    def verify_user_token(self, token: str) -> dict[str, Any]: ...

    def verify_service_token(self, token: str) -> dict[str, Any]: ...
