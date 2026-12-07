"""Identity application use cases covering IDN1 (Auth & JWT/Refresh) and IDN2 (Profile & Lookup)."""

import json
import logging
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from app.domain.models import DomainError, UserRecord
from app.domain.ports import (
    EventBrokerPort,
    OutboxRepositoryPort,
    PasswordHasherPort,
    RefreshTokenRepositoryPort,
    TokenProviderPort,
    UserRepositoryPort,
)
from app.domain.validation import normalize_username, validate_password

_auth_logger = logging.getLogger("identity.auth")


def _ensure_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


@dataclass(frozen=True, slots=True)
class AuthSession:
    access_token: str
    token_type: str
    expires_in: int
    user: UserRecord
    refresh_token: str | None = None
    refresh_expires_in: int | None = None


class RegisterUserUseCase:
    """IDN1: Validate credentials, normalize username, hash password, and persist user."""

    def __init__(self, repo: UserRepositoryPort, hasher: PasswordHasherPort) -> None:
        self._repo = repo
        self._hasher = hasher

    async def execute(self, username: str, password: str) -> UserRecord:
        normalized = normalize_username(username)
        validated_password = validate_password(password)
        password_hash = self._hasher.hash_password(validated_password)
        return await self._repo.create_user(username=normalized, password_hash=password_hash)


class LoginUserUseCase:
    """IDN1: Verify credentials and issue a Bearer access token + hashed refresh token."""

    def __init__(
        self,
        repo: UserRepositoryPort,
        hasher: PasswordHasherPort,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort | None = None,
    ) -> None:
        self._repo = repo
        self._hasher = hasher
        self._tokens = tokens
        self._refresh_repo = refresh_repo

    async def execute(self, username: str, password: str) -> AuthSession:
        user = await self._repo.get_by_username(username)
        if user is None or not self._hasher.verify_password(password, user.password_hash):
            raise DomainError(
                code="INVALID_CREDENTIALS",
                message="Sai tên đăng nhập hoặc mật khẩu.",
                status_code=401,
            )

        access_token = self._tokens.issue_user_token(user_id=user.id, username=user.username)
        refresh_token: str | None = None
        refresh_expires_in: int | None = None
        if self._refresh_repo is not None:
            refresh_token = self._tokens.generate_refresh_token()
            token_hash = self._tokens.hash_refresh_token(refresh_token)
            refresh_expires_in = self._tokens.refresh_token_ttl_seconds
            expires_at = datetime.now(UTC) + timedelta(seconds=refresh_expires_in)
            await self._refresh_repo.create_token(
                user_id=user.id,
                family_id=str(uuid.uuid4()),
                token_hash=token_hash,
                expires_at=expires_at,
            )

        return AuthSession(
            access_token=access_token,
            token_type="Bearer",
            expires_in=self._tokens.token_ttl_seconds,
            user=user,
            refresh_token=refresh_token,
            refresh_expires_in=refresh_expires_in,
        )


class RefreshSessionUseCase:
    """IDN1: Rotate hashed refresh token with family reuse detection."""

    def __init__(
        self,
        repo: UserRepositoryPort,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort,
    ) -> None:
        self._repo = repo
        self._tokens = tokens
        self._refresh_repo = refresh_repo

    async def execute(self, raw_refresh_token: str) -> AuthSession:
        now = datetime.now(UTC)
        token_hash = self._tokens.hash_refresh_token(raw_refresh_token)
        record = await self._refresh_repo.get_by_hash(token_hash)
        if record is None:
            raise DomainError("UNAUTHENTICATED", "Phiên đăng nhập không hợp lệ.", 401)

        if record.revoked_at is not None:
            revoked = await self._refresh_repo.revoke_family(record.family_id, now)
            _auth_logger.warning(
                "Refresh token reuse detected: family_id=%s user_id=%s revoked_count=%s",
                record.family_id,
                record.user_id,
                revoked,
            )
            raise DomainError("UNAUTHENTICATED", "Refresh token đã bị thu hồi.", 401)

        if _ensure_utc(record.expires_at) <= now:
            await self._refresh_repo.revoke_family(record.family_id, now)
            raise DomainError("UNAUTHENTICATED", "Phiên đăng nhập đã hết hạn.", 401)

        user = await self._repo.get_by_id(record.user_id)
        if user is None:
            await self._refresh_repo.revoke_family(record.family_id, now)
            raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)

        new_raw_refresh = self._tokens.generate_refresh_token()
        new_hash = self._tokens.hash_refresh_token(new_raw_refresh)
        refresh_ttl = self._tokens.refresh_token_ttl_seconds
        rotated = await self._refresh_repo.rotate_token(
            old_token_id=record.id,
            user_id=user.id,
            family_id=record.family_id,
            new_token_hash=new_hash,
            new_expires_at=now + timedelta(seconds=refresh_ttl),
            now=now,
        )
        if rotated is None:
            await self._refresh_repo.revoke_family(record.family_id, now)
            _auth_logger.warning(
                "Concurrent refresh token reuse detected: family_id=%s user_id=%s",
                record.family_id,
                record.user_id,
            )
            raise DomainError("UNAUTHENTICATED", "Refresh token đã bị thu hồi.", 401)

        new_access_token = self._tokens.issue_user_token(user_id=user.id, username=user.username)
        return AuthSession(
            access_token=new_access_token,
            token_type="Bearer",
            expires_in=self._tokens.token_ttl_seconds,
            user=user,
            refresh_token=new_raw_refresh,
            refresh_expires_in=refresh_ttl,
        )


class LogoutUseCase:
    """IDN1: Idempotently revoke the refresh token family on logout."""

    def __init__(
        self,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort,
    ) -> None:
        self._tokens = tokens
        self._refresh_repo = refresh_repo

    async def execute(self, raw_refresh_token: str) -> None:
        token_hash = self._tokens.hash_refresh_token(raw_refresh_token)
        record = await self._refresh_repo.get_by_hash(token_hash)
        if record is not None:
            await self._refresh_repo.revoke_family(record.family_id, datetime.now(UTC))


class RevokeTokensUseCase:
    """IDN1: Revoke a caller's specific refresh family or all active refresh tokens."""

    def __init__(
        self,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort,
    ) -> None:
        self._tokens = tokens
        self._refresh_repo = refresh_repo

    async def execute(
        self,
        user_id: str,
        refresh_token: str | None = None,
        revoke_all: bool = False,
    ) -> int:
        now = datetime.now(UTC)
        if revoke_all or not refresh_token:
            return await self._refresh_repo.revoke_all_for_user(user_id, now)

        token_hash = self._tokens.hash_refresh_token(refresh_token)
        record = await self._refresh_repo.get_by_hash(token_hash)
        if record is None or record.user_id != user_id:
            return 0
        return await self._refresh_repo.revoke_family(record.family_id, now)


class GoogleOAuthUseCase:
    """IDN1: Optional Google OAuth flow (returns 501 GOOGLE_DISABLED when disabled)."""

    def __init__(self, enabled: bool) -> None:
        self._enabled = enabled

    def ensure_enabled(self) -> None:
        if not self._enabled:
            raise DomainError(
                code="GOOGLE_DISABLED",
                message="Đăng nhập Google chưa được bật.",
                status_code=501,
            )
        raise DomainError(
            code="GOOGLE_DISABLED",
            message="Đăng nhập Google chưa được bật.",
            status_code=501,
        )


class GetCurrentUserUseCase:
    """IDN2: Authenticate bearer token and load current user profile."""

    def __init__(self, repo: UserRepositoryPort, tokens: TokenProviderPort) -> None:
        self._repo = repo
        self._tokens = tokens

    async def execute(self, bearer_token: str) -> UserRecord:
        payload = self._tokens.verify_user_token(bearer_token)
        user_id = str(payload["sub"])
        user = await self._repo.get_by_id(user_id)
        if user is None:
            raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
        return user


class LookupUserByUsernameUseCase:
    """IDN2: Exact case-insensitive username lookup for authenticated callers."""

    def __init__(self, repo: UserRepositoryPort) -> None:
        self._repo = repo

    async def execute(self, username: str) -> UserRecord:
        user = await self._repo.get_by_username(username)
        if user is None:
            raise DomainError(
                code="USER_NOT_FOUND",
                message="Không tìm thấy người dùng.",
                status_code=404,
            )
        return user


class InternalGetUserUseCase:
    """IDN2: Service-to-service user lookup by UUID."""

    def __init__(self, repo: UserRepositoryPort) -> None:
        self._repo = repo

    async def execute(self, user_id: str) -> UserRecord:
        user = await self._repo.get_by_id(user_id)
        if user is None:
            raise DomainError(
                code="USER_NOT_FOUND",
                message="Không tìm thấy người dùng.",
                status_code=404,
            )
        return user


class DispatchOutboxUseCase:
    """Publish pending Identity outbox events to the async broker and mark published."""

    def __init__(
        self,
        outbox_repo: OutboxRepositoryPort,
        broker: EventBrokerPort,
        channel: str = "webchat:identity:events",
    ) -> None:
        self._outbox_repo = outbox_repo
        self._broker = broker
        self._channel = channel

    async def execute(self, batch_size: int = 100) -> int:
        events = await self._outbox_repo.fetch_unpublished(limit=batch_size)
        if not events:
            return 0

        published_ids: list[str] = []
        for event in events:
            envelope = json.dumps(
                {
                    "id": event.id,
                    "type": event.event_type,
                    "aggregate_id": event.aggregate_id,
                    "payload": json.loads(event.payload_json),
                    "created_at": _ensure_utc(event.created_at).isoformat(),
                }
            )
            await self._broker.publish(self._channel, envelope)
            published_ids.append(event.id)

        await self._outbox_repo.mark_published(published_ids, datetime.now(UTC))
        return len(published_ids)
