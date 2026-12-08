"""Identity application use cases covering IDN1 (Auth & JWT/Refresh) and IDN2 (Profile & Lookup)."""

import asyncio
import hmac
import json
import logging
import re
import secrets
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from app.domain.models import DomainError, UserRecord
from app.domain.ports import (
    EventBrokerPort,
    GoogleOAuthClientPort,
    LoginRateLimiterPort,
    OAuthFlowRepositoryPort,
    OAuthIdentityRepositoryPort,
    OutboxRepositoryPort,
    PasswordHasherPort,
    RefreshTokenRepositoryPort,
    SessionRevocationPort,
    TokenProviderPort,
    UserRepositoryPort,
)
from app.domain.security import generate_oauth_token, generate_pkce_pair, sign_jwt, verify_jwt
from app.domain.validation import normalize_username, validate_display_name, validate_password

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

    async def execute(
        self,
        username: str,
        password: str,
        display_name: str | None = None,
    ) -> UserRecord:
        normalized = normalize_username(username)
        validated_password = validate_password(password)
        resolved_display_name = (
            validate_display_name(display_name)
            if display_name is not None
            else normalized
        )
        password_hash = await asyncio.to_thread(self._hasher.hash_password, validated_password)
        return await self._repo.create_user(
            username=normalized,
            password_hash=password_hash,
            display_name=resolved_display_name,
        )


class LoginUserUseCase:
    """IDN1: Verify credentials and issue a Bearer access token + hashed refresh token."""

    def __init__(
        self,
        repo: UserRepositoryPort,
        hasher: PasswordHasherPort,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort | None = None,
        rate_limiter: LoginRateLimiterPort | None = None,
        max_attempts: int = 8,
        window_seconds: int = 60,
    ) -> None:
        self._repo = repo
        self._hasher = hasher
        self._tokens = tokens
        self._refresh_repo = refresh_repo
        self._rate_limiter = rate_limiter
        self._max_attempts = max_attempts
        self._window_seconds = window_seconds

    async def execute(
        self,
        username: str,
        password: str,
        client_ip: str = "unknown",
    ) -> AuthSession:
        rate_key = f"{client_ip}:{username.strip().lower()}"
        if self._rate_limiter is not None:
            retry_after = await self._rate_limiter.check_allowed(rate_key)
            if retry_after is not None:
                raise DomainError(
                    code="RATE_LIMITED",
                    message="Quá nhiều lần đăng nhập thất bại. Vui lòng thử lại sau.",
                    status_code=429,
                )

        user = await self._repo.get_by_username(username)
        password_ok = (
            user is not None
            and await asyncio.to_thread(self._hasher.verify_password, password, user.password_hash)
        )
        if not password_ok:
            if self._rate_limiter is not None:
                await self._rate_limiter.record_failure(
                    rate_key,
                    self._max_attempts,
                    self._window_seconds,
                )
            raise DomainError(
                code="INVALID_CREDENTIALS",
                message="Sai tên đăng nhập hoặc mật khẩu.",
                status_code=401,
            )

        if self._rate_limiter is not None:
            await self._rate_limiter.reset(rate_key)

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
    """IDN1: Idempotently revoke the refresh token family and optional caller JWT on logout."""

    def __init__(
        self,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort,
        revocation_store: SessionRevocationPort | None = None,
    ) -> None:
        self._tokens = tokens
        self._refresh_repo = refresh_repo
        self._revocation_store = revocation_store

    async def execute(self, raw_refresh_token: str, access_token: str | None = None) -> None:
        token_hash = self._tokens.hash_refresh_token(raw_refresh_token)
        record = await self._refresh_repo.get_by_hash(token_hash)
        if record is not None:
            await self._refresh_repo.revoke_family(record.family_id, datetime.now(UTC))

        if access_token and self._revocation_store is not None:
            try:
                claims = self._tokens.verify_user_token(access_token)
            except DomainError:
                return
            jti = claims.get("jti")
            exp = claims.get("exp")
            if isinstance(jti, str) and jti and isinstance(exp, int):
                remaining = max(1, exp - int(time.time()))
                await self._revocation_store.revoke_jti(jti, remaining)


class RevokeTokensUseCase:
    """IDN1: Revoke a caller's specific refresh family or all active sessions."""

    def __init__(
        self,
        tokens: TokenProviderPort,
        refresh_repo: RefreshTokenRepositoryPort,
        revocation_store: SessionRevocationPort | None = None,
    ) -> None:
        self._tokens = tokens
        self._refresh_repo = refresh_repo
        self._revocation_store = revocation_store

    async def execute(
        self,
        user_id: str,
        refresh_token: str | None = None,
        revoke_all: bool = False,
        access_jti: str | None = None,
        access_exp: int | None = None,
    ) -> int:
        now = datetime.now(UTC)
        if revoke_all or not refresh_token:
            revoked = await self._refresh_repo.revoke_all_for_user(user_id, now)
            if self._revocation_store is not None:
                cutoff_ms = time.time_ns() // 1_000_000
                await self._revocation_store.revoke_user_before(
                    user_id, cutoff_ms, self._tokens.token_ttl_seconds
                )
                if access_jti:
                    remaining = (
                        max(1, access_exp - int(time.time()))
                        if isinstance(access_exp, int)
                        else self._tokens.token_ttl_seconds
                    )
                    await self._revocation_store.revoke_jti(access_jti, remaining)
            return revoked

        token_hash = self._tokens.hash_refresh_token(refresh_token)
        record = await self._refresh_repo.get_by_hash(token_hash)
        if record is None or record.user_id != user_id:
            return 0
        return await self._refresh_repo.revoke_family(record.family_id, now)


def _derive_google_username(email: str) -> str:
    local = email.split("@", 1)[0].lower()
    cleaned = re.sub(r"[^a-z0-9_]", "_", local).strip("_")
    base = (cleaned or "user")[:24]
    if len(base) < 3:
        base = f"user_{base}".strip("_")
    tag = 1000 + secrets.randbelow(9000)
    return f"{base}_{tag}"[:32]


class GoogleOAuthUseCase:
    """IDN1/IDN3: Google OAuth 2.0 Authorization Code + PKCE S256 + single-use state."""

    def __init__(
        self,
        *,
        enabled: bool,
        cookie_secret: str = "",
        flow_repo: OAuthFlowRepositoryPort | None = None,
        oauth_identity_repo: OAuthIdentityRepositoryPort | None = None,
        google_client: GoogleOAuthClientPort | None = None,
        tokens: TokenProviderPort | None = None,
        refresh_repo: RefreshTokenRepositoryPort | None = None,
        flow_ttl_seconds: int = 300,
    ) -> None:
        self._enabled = enabled
        self._cookie_secret = cookie_secret
        self._flow_repo = flow_repo
        self._oauth_identity_repo = oauth_identity_repo
        self._google_client = google_client
        self._tokens = tokens
        self._refresh_repo = refresh_repo
        self._flow_ttl_seconds = flow_ttl_seconds

    def ensure_enabled(self) -> None:
        if not self._enabled:
            raise DomainError(
                code="GOOGLE_DISABLED",
                message="Đăng nhập Google chưa được bật.",
                status_code=501,
            )

    async def start_flow(self) -> tuple[str, str]:
        self.ensure_enabled()
        if self._google_client is None or self._flow_repo is None or self._tokens is None:
            raise DomainError(
                code="GOOGLE_UNAVAILABLE",
                message="Cấu hình đăng nhập Google chưa đầy đủ.",
                status_code=503,
            )

        state = generate_oauth_token(32)
        nonce = generate_oauth_token(24)
        code_verifier, code_challenge = generate_pkce_pair()
        state_hash = self._tokens.hash_refresh_token(state)

        now = datetime.now(UTC)
        expires_at = now + timedelta(seconds=self._flow_ttl_seconds)
        await self._flow_repo.create_flow(
            state_hash=state_hash,
            code_verifier=code_verifier,
            nonce=nonce,
            expires_at=expires_at,
        )

        now_ts = int(now.timestamp())
        flow_cookie = sign_jwt(
            {
                "sub": state_hash,
                "state": state,
                "aud": "google-oauth-flow",
                "iss": "webchat-identity",
                "iat": now_ts,
                "exp": now_ts + self._flow_ttl_seconds,
            },
            self._cookie_secret,
        )
        authorize_url = self._google_client.build_authorize_url(
            state=state,
            nonce=nonce,
            code_challenge=code_challenge,
        )
        return authorize_url, flow_cookie

    async def exchange_code(
        self,
        *,
        code: str,
        state: str,
        cookie_value: str | None,
    ) -> AuthSession:
        self.ensure_enabled()
        if (
            self._google_client is None
            or self._flow_repo is None
            or self._oauth_identity_repo is None
            or self._tokens is None
            or self._refresh_repo is None
        ):
            raise DomainError(
                code="GOOGLE_UNAVAILABLE",
                message="Cấu hình đăng nhập Google chưa đầy đủ.",
                status_code=503,
            )

        if not cookie_value or not state:
            raise DomainError(
                "OAUTH_STATE_INVALID",
                "Trạng thái đăng nhập Google không hợp lệ.",
                400,
            )

        try:
            claims = verify_jwt(
                cookie_value,
                secret=self._cookie_secret,
                expected_audience="google-oauth-flow",
                expected_issuer="webchat-identity",
            )
        except DomainError as exc:
            raise DomainError(
                "OAUTH_STATE_INVALID",
                "Phiên xác thực Google đã hết hạn hoặc không hợp lệ.",
                400,
            ) from exc

        cookie_state = claims.get("state")
        if not isinstance(cookie_state, str) or not hmac.compare_digest(cookie_state, state):
            raise DomainError("OAUTH_STATE_INVALID", "State OAuth không khớp.", 400)

        now = datetime.now(UTC)
        state_hash = self._tokens.hash_refresh_token(state)
        flow = await self._flow_repo.consume_flow(state_hash, now)
        if flow is None or _ensure_utc(flow.expires_at) <= now:
            raise DomainError(
                "OAUTH_STATE_INVALID",
                "State OAuth đã được sử dụng hoặc đã hết hạn.",
                400,
            )

        google_user = await self._google_client.exchange_code(
            code=code,
            code_verifier=flow.code_verifier,
            expected_nonce=flow.nonce,
        )

        user = await self._oauth_identity_repo.get_user_by_provider("google", google_user.sub)
        if user is None:
            raw_display_name = (
                google_user.name.replace("\x00", "").strip()[:64]
                if isinstance(google_user.name, str)
                else ""
            )
            for attempt in range(5):
                candidate_username = _derive_google_username(google_user.email)
                try:
                    user = await self._oauth_identity_repo.create_user_with_oauth(
                        provider="google",
                        provider_user_id=google_user.sub,
                        email=google_user.email,
                        username=candidate_username,
                        display_name=raw_display_name or candidate_username,
                    )
                    break
                except DomainError as exc:
                    if exc.code != "USERNAME_TAKEN" or attempt == 4:
                        raise

        access_token = self._tokens.issue_user_token(user_id=user.id, username=user.username)
        refresh_token = self._tokens.generate_refresh_token()
        refresh_hash = self._tokens.hash_refresh_token(refresh_token)
        refresh_ttl = self._tokens.refresh_token_ttl_seconds
        await self._refresh_repo.create_token(
            user_id=user.id,
            family_id=str(uuid.uuid4()),
            token_hash=refresh_hash,
            expires_at=now + timedelta(seconds=refresh_ttl),
        )
        return AuthSession(
            access_token=access_token,
            token_type="Bearer",
            expires_in=self._tokens.token_ttl_seconds,
            user=user,
            refresh_token=refresh_token,
            refresh_expires_in=refresh_ttl,
        )


class GetCurrentUserUseCase:
    """IDN2: Authenticate bearer token and load current user profile."""

    def __init__(
        self,
        repo: UserRepositoryPort,
        tokens: TokenProviderPort,
        revocation_store: SessionRevocationPort | None = None,
    ) -> None:
        self._repo = repo
        self._tokens = tokens
        self._revocation_store = revocation_store

    async def execute(self, bearer_token: str) -> UserRecord:
        payload = self._tokens.verify_user_token(bearer_token)
        user_id = str(payload["sub"])
        if self._revocation_store is not None:
            raw_jti = payload.get("jti")
            raw_iat_ms = payload.get("iat_ms")
            jti = raw_jti if isinstance(raw_jti, str) else None
            iat_ms = raw_iat_ms if isinstance(raw_iat_ms, int) else None
            if await self._revocation_store.is_revoked(
                user_id=user_id, jti=jti, iat_ms=iat_ms
            ):
                raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
        user = await self._repo.get_by_id(user_id)
        if user is None:
            raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)
        return user


class UpdateProfileUseCase:
    """IDN2: Update mutable non-unique display_name for the authenticated user."""

    def __init__(self, repo: UserRepositoryPort) -> None:
        self._repo = repo

    async def execute(self, user_id: str, display_name: str) -> UserRecord:
        cleaned = validate_display_name(display_name)
        user = await self._repo.update_display_name(user_id=user_id, display_name=cleaned)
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
