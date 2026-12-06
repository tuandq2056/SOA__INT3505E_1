"""Outbound cryptographic and JWT adapters implementing domain security ports."""

from typing import Any

from app.config import Settings
from app.domain.security import (
    generate_refresh_token,
    hash_password,
    hash_refresh_token,
    issue_access_token,
    verify_jwt,
    verify_password,
)


class Pbkdf2PasswordHasher:
    """Outbound password hashing adapter backed by PBKDF2-HMAC-SHA256."""

    def hash_password(self, password: str) -> str:
        return hash_password(password)

    def verify_password(self, password: str, password_hash: str) -> bool:
        return verify_password(password, password_hash)


class JwtTokenAdapter:
    """Outbound JWT token adapter backed by HS256 signing & verification."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings

    @property
    def token_ttl_seconds(self) -> int:
        return self._settings.token_ttl_seconds

    @property
    def refresh_token_ttl_seconds(self) -> int:
        return self._settings.refresh_token_ttl_seconds

    def issue_user_token(self, user_id: str, username: str) -> str:
        return issue_access_token(
            user_id=user_id,
            username=username,
            secret=self._settings.jwt_secret,
            issuer=self._settings.jwt_issuer,
            ttl_seconds=self._settings.token_ttl_seconds,
        )

    def generate_refresh_token(self) -> str:
        return generate_refresh_token()

    def hash_refresh_token(self, raw_token: str) -> str:
        pepper = self._settings.refresh_token_pepper or self._settings.jwt_secret
        return hash_refresh_token(raw_token, pepper)

    def verify_user_token(self, token: str) -> dict[str, Any]:
        return verify_jwt(
            token,
            secret=self._settings.jwt_secret,
            expected_audience="webchat",
            expected_issuer=self._settings.jwt_issuer,
        )

    def verify_service_token(self, token: str) -> dict[str, Any]:
        return verify_jwt(
            token,
            secret=self._settings.service_jwt_secret,
            expected_audience="identity-internal",
            expected_issuer=None,
            wrong_audience_status=403,
            wrong_audience_code="SERVICE_FORBIDDEN",
            wrong_audience_message="Không có quyền truy cập dịch vụ nội bộ.",
        )
