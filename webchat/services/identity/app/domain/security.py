import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import uuid
from typing import Any

from app.domain.models import DomainError

_PBKDF2_ITERATIONS = 210_000
_TOKEN_TTL_SECONDS = 3600


def generate_refresh_token() -> str:
    """Generate a high-entropy URL-safe opaque refresh token (384 bits)."""
    return secrets.token_urlsafe(48)


def hash_refresh_token(raw_token: str, pepper: str) -> str:
    """Derive a keyed SHA-256 digest for storing and looking up refresh tokens."""
    return hmac.new(
        pepper.encode("utf-8"),
        raw_token.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def generate_pkce_pair() -> tuple[str, str]:
    """Generate a RFC 7636 PKCE (code_verifier, S256 code_challenge) pair."""
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def generate_oauth_token(nbytes: int = 32) -> str:
    """Generate a random URL-safe state or nonce value for OAuth flows."""
    return secrets.token_urlsafe(nbytes)


def hash_password(password: str) -> str:
    """Hash a password using PBKDF2-HMAC-SHA256 with a random 16-byte salt."""
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt,
        _PBKDF2_ITERATIONS,
    )
    return f"pbkdf2_sha256${_PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored PBKDF2-HMAC-SHA256 hash."""
    parts = stored_hash.split("$")
    if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
        return False
    try:
        iterations = int(parts[1])
        salt = bytes.fromhex(parts[2])
        expected_digest = bytes.fromhex(parts[3])
    except ValueError:
        return False

    actual_digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt,
        iterations,
    )
    return hmac.compare_digest(actual_digest, expected_digest)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def issue_access_token(
    *,
    user_id: str,
    username: str,
    secret: str,
    issuer: str = "webchat-identity",
    audience: str = "webchat",
    ttl_seconds: int = _TOKEN_TTL_SECONDS,
    now: int | None = None,
) -> str:
    """Issue a signed HS256 JWT access token."""
    issued_at = int(time.time()) if now is None else now
    issued_at_ms = time.time_ns() // 1_000_000 if now is None else now * 1000
    payload: dict[str, Any] = {
        "sub": user_id,
        "username": username,
        "aud": audience,
        "iss": issuer,
        "iat": issued_at,
        "iat_ms": issued_at_ms,
        "exp": issued_at + ttl_seconds,
        "jti": str(uuid.uuid4()),
    }
    return sign_jwt(payload, secret)


def sign_jwt(payload: dict[str, Any], secret: str) -> str:
    """Sign an arbitrary JWT payload using HS256."""
    header_b64 = _b64url_encode(
        json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8")
    )
    payload_b64 = _b64url_encode(
        json.dumps(payload, separators=(",", ":")).encode("utf-8")
    )
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    signature = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{header_b64}.{payload_b64}.{_b64url_encode(signature)}"


def verify_jwt(
    token: str,
    *,
    secret: str,
    expected_audience: str,
    expected_issuer: str | None = None,
    now: int | None = None,
    wrong_audience_status: int = 401,
    wrong_audience_code: str = "UNAUTHENTICATED",
    wrong_audience_message: str = "Cần đăng nhập.",
) -> dict[str, Any]:
    """Verify HS256 JWT signature, expiry, issuer and audience."""
    parts = token.split(".")
    if len(parts) != 3:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)

    header_b64, payload_b64, sig_b64 = parts
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()

    try:
        actual_sig = _b64url_decode(sig_b64)
        header = json.loads(_b64url_decode(header_b64))
        payload = json.loads(_b64url_decode(payload_b64))
    except (ValueError, json.JSONDecodeError) as exc:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401) from exc

    if header.get("alg") != "HS256" or not hmac.compare_digest(actual_sig, expected_sig):
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)

    current_time = int(time.time()) if now is None else now
    exp = payload.get("exp")
    if not isinstance(exp, int) or exp <= current_time:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)

    if expected_issuer is not None and payload.get("iss") != expected_issuer:
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)

    if payload.get("aud") != expected_audience:
        raise DomainError(wrong_audience_code, wrong_audience_message, wrong_audience_status)

    if not payload.get("sub"):
        raise DomainError("UNAUTHENTICATED", "Cần đăng nhập.", 401)

    return payload
