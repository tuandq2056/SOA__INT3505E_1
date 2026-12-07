"""Pure domain ports for the Identity service (ADR 0001 Hexagonal Architecture)."""

from datetime import datetime
from typing import Any, Protocol

from app.domain.models import OutboxEventRecord, RefreshTokenRecord, UserRecord


class OutboxRepositoryPort(Protocol):
    """Outbound port for transactional outbox queries and ack updates."""

    async def fetch_unpublished(self, limit: int = 100) -> list[OutboxEventRecord]: ...

    async def mark_published(self, event_ids: list[str], published_at: datetime) -> int: ...


class EventBrokerPort(Protocol):
    """Outbound port for asynchronous event publication (e.g. Redis Pub/Sub)."""

    async def publish(self, channel: str, message: str) -> None: ...

    async def close(self) -> None: ...


class UserRepositoryPort(Protocol):
    """Outbound port for user persistence operations."""

    async def create_user(self, username: str, password_hash: str) -> UserRecord: ...

    async def get_by_username(self, username: str) -> UserRecord | None: ...

    async def get_by_id(self, user_id: str) -> UserRecord | None: ...


class RefreshTokenRepositoryPort(Protocol):
    """Outbound port for hashed refresh token storage, rotation, and revocation."""

    async def create_token(
        self,
        user_id: str,
        family_id: str,
        token_hash: str,
        expires_at: datetime,
    ) -> RefreshTokenRecord: ...

    async def get_by_hash(self, token_hash: str) -> RefreshTokenRecord | None: ...

    async def rotate_token(
        self,
        old_token_id: str,
        user_id: str,
        family_id: str,
        new_token_hash: str,
        new_expires_at: datetime,
        now: datetime,
    ) -> RefreshTokenRecord | None: ...

    async def revoke_family(self, family_id: str, revoked_at: datetime) -> int: ...

    async def revoke_all_for_user(self, user_id: str, revoked_at: datetime) -> int: ...


class PasswordHasherPort(Protocol):
    """Outbound port for password hashing and verification."""

    def hash_password(self, password: str) -> str: ...

    def verify_password(self, password: str, password_hash: str) -> bool: ...


class TokenProviderPort(Protocol):
    """Outbound port for issuing and verifying user/service JWTs and refresh tokens."""

    @property
    def token_ttl_seconds(self) -> int: ...

    @property
    def refresh_token_ttl_seconds(self) -> int: ...

    def issue_user_token(self, user_id: str, username: str) -> str: ...

    def generate_refresh_token(self) -> str: ...

    def hash_refresh_token(self, raw_token: str) -> str: ...

    def verify_user_token(self, token: str) -> dict[str, Any]: ...

    def verify_service_token(self, token: str) -> dict[str, Any]: ...
