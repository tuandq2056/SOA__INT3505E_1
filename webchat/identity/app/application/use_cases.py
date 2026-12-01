"""Identity application use cases covering IDN1 (Auth & JWT) and IDN2 (Profile & Lookup)."""

from dataclasses import dataclass

from app.domain.models import DomainError, UserRecord
from app.domain.ports import PasswordHasherPort, TokenProviderPort, UserRepositoryPort
from app.domain.validation import normalize_username, validate_password


@dataclass(frozen=True, slots=True)
class AuthSession:
    access_token: str
    token_type: str
    expires_in: int
    user: UserRecord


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
    """IDN1: Verify credentials and issue a Bearer access token."""

    def __init__(
        self,
        repo: UserRepositoryPort,
        hasher: PasswordHasherPort,
        tokens: TokenProviderPort,
    ) -> None:
        self._repo = repo
        self._hasher = hasher
        self._tokens = tokens

    async def execute(self, username: str, password: str) -> AuthSession:
        user = await self._repo.get_by_username(username)
        if user is None or not self._hasher.verify_password(password, user.password_hash):
            raise DomainError(
                code="INVALID_CREDENTIALS",
                message="Sai tên đăng nhập hoặc mật khẩu.",
                status_code=401,
            )

        token = self._tokens.issue_user_token(user_id=user.id, username=user.username)
        return AuthSession(
            access_token=token,
            token_type="Bearer",
            expires_in=self._tokens.token_ttl_seconds,
            user=user,
        )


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
