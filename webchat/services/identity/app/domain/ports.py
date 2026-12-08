"""Pure domain ports for the Identity service (ADR 0001 Hexagonal Architecture)."""

from datetime import datetime
from typing import Any, Protocol

from app.domain.models import (
    GoogleUserInfo,
    OAuthFlowRecord,
    OutboxEventRecord,
    RefreshTokenRecord,
    UserRecord,
)


class OAuthFlowRepositoryPort(Protocol):
    """Outbound port for single-use OAuth state and PKCE verifier storage."""

    async def create_flow(
        self,
        state_hash: str,
        code_verifier: str,
        nonce: str,
        expires_at: datetime,
    ) -> OAuthFlowRecord: ...

    async def consume_flow(self, state_hash: str, now: datetime) -> OAuthFlowRecord | None: ...


class OAuthIdentityRepositoryPort(Protocol):
    """Outbound port linking external OAuth subjects (Google sub) to local users."""

    async def get_user_by_provider(
        self, provider: str, provider_user_id: str
    ) -> UserRecord | None: ...

    async def create_user_with_oauth(
        self,
        provider: str,
        provider_user_id: str,
        email: str,
        username: str,
        display_name: str | None = None,
    ) -> UserRecord: ...


class GoogleOAuthClientPort(Protocol):
    """Outbound port for exchanging authorization codes with Google OAuth/OIDC."""

    def build_authorize_url(self, *, state: str, nonce: str, code_challenge: str) -> str: ...

    async def exchange_code(
        self,
        *,
        code: str,
        code_verifier: str,
        expected_nonce: str | None = None,
    ) -> GoogleUserInfo: ...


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

    async def create_user(
        self, username: str, password_hash: str, display_name: str | None = None
    ) -> UserRecord: ...

    async def get_by_username(self, username: str) -> UserRecord | None: ...

    async def get_by_id(self, user_id: str) -> UserRecord | None: ...

    async def update_display_name(
        self, user_id: str, display_name: str
    ) -> UserRecord | None: ...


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


class SessionRevocationPort(Protocol):
    """Outbound port for immediate JWT revocation tracking across logout/revoke_all."""

    async def revoke_jti(self, jti: str, ttl_seconds: int) -> None: ...

    async def revoke_user_before(
        self, user_id: str, cutoff_ms: int, ttl_seconds: int
    ) -> None: ...

    async def is_revoked(
        self, *, user_id: str, jti: str | None, iat_ms: int | None
    ) -> bool: ...


class LoginRateLimiterPort(Protocol):
    """Outbound port for per-account failed login throttling."""

    async def check_allowed(self, key: str) -> int | None: ...

    async def record_failure(self, key: str, max_attempts: int, window_seconds: int) -> None: ...

    async def reset(self, key: str) -> None: ...
