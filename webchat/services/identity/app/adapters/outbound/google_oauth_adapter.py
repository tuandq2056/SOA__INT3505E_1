"""Outbound HTTP adapter implementing Google OAuth 2.0 + OIDC Authorization Code + PKCE."""

from __future__ import annotations

import base64
import hmac
import json
from urllib.parse import urlencode

import httpx

from app.domain.models import DomainError, GoogleUserInfo

GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"


def _extract_unverified_id_token_claims(id_token: str) -> dict | None:
    parts = id_token.split(".")
    if len(parts) != 3:
        return None
    try:
        padded = parts[1] + ("=" * (-len(parts[1]) % 4))
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        claims = json.loads(decoded.decode("utf-8"))
        return claims if isinstance(claims, dict) else None
    except (ValueError, UnicodeDecodeError, json.JSONDecodeError):
        return None


class HttpGoogleOAuthClient:
    """Google OAuth 2.0 client using Authorization Code flow + PKCE S256."""

    def __init__(
        self,
        *,
        client_id: str,
        client_secret: str,
        redirect_uri: str,
        timeout_seconds: float = 5.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._client_id = client_id
        self._client_secret = client_secret
        self._redirect_uri = redirect_uri
        self._timeout = timeout_seconds
        self._transport = transport

    def build_authorize_url(self, *, state: str, nonce: str, code_challenge: str) -> str:
        params = urlencode(
            {
                "client_id": self._client_id,
                "redirect_uri": self._redirect_uri,
                "response_type": "code",
                "scope": "openid email profile",
                "state": state,
                "nonce": nonce,
                "code_challenge": code_challenge,
                "code_challenge_method": "S256",
                "access_type": "offline",
                "prompt": "select_account",
            }
        )
        return f"{GOOGLE_AUTHORIZE_URL}?{params}"

    async def exchange_code(
        self,
        *,
        code: str,
        code_verifier: str,
        expected_nonce: str | None = None,
    ) -> GoogleUserInfo:
        async with httpx.AsyncClient(
            timeout=self._timeout,
            transport=self._transport,
            trust_env=False,
        ) as client:
            try:
                token_res = await client.post(
                    GOOGLE_TOKEN_URL,
                    data={
                        "code": code,
                        "client_id": self._client_id,
                        "client_secret": self._client_secret,
                        "redirect_uri": self._redirect_uri,
                        "grant_type": "authorization_code",
                        "code_verifier": code_verifier,
                    },
                )
            except httpx.HTTPError as exc:
                raise DomainError(
                    code="GOOGLE_UNAVAILABLE",
                    message="Không kết nối được tới Google.",
                    status_code=503,
                ) from exc

            if token_res.status_code >= 500:
                raise DomainError(
                    code="GOOGLE_UNAVAILABLE",
                    message="Dịch vụ Google đang tạm gián đoạn.",
                    status_code=503,
                )
            if token_res.status_code != 200:
                raise DomainError(
                    code="GOOGLE_CODE_INVALID",
                    message="Mã xác thực Google không hợp lệ hoặc đã hết hạn.",
                    status_code=401,
                )

            token_data = token_res.json()
            access_token = token_data.get("access_token")
            if not isinstance(access_token, str) or not access_token:
                raise DomainError(
                    code="GOOGLE_CODE_INVALID",
                    message="Không nhận được token hợp lệ từ Google.",
                    status_code=401,
                )

            raw_id_token = token_data.get("id_token")
            if expected_nonce is not None and isinstance(raw_id_token, str) and raw_id_token:
                id_claims = _extract_unverified_id_token_claims(raw_id_token)
                token_nonce = id_claims.get("nonce") if id_claims else None
                if not isinstance(token_nonce, str) or not hmac.compare_digest(
                    token_nonce, expected_nonce
                ):
                    raise DomainError(
                        code="GOOGLE_CODE_INVALID",
                        message="Nonce xác thực Google không hợp lệ.",
                        status_code=401,
                    )

            try:
                info_res = await client.get(
                    GOOGLE_USERINFO_URL,
                    headers={"Authorization": f"Bearer {access_token}"},
                )
            except httpx.HTTPError as exc:
                raise DomainError(
                    code="GOOGLE_UNAVAILABLE",
                    message="Không lấy được thông tin tài khoản Google.",
                    status_code=503,
                ) from exc

            if info_res.status_code >= 500:
                raise DomainError(
                    code="GOOGLE_UNAVAILABLE",
                    message="Dịch vụ Google đang tạm gián đoạn.",
                    status_code=503,
                )
            if info_res.status_code != 200:
                raise DomainError(
                    code="GOOGLE_CODE_INVALID",
                    message="Không xác minh được người dùng Google.",
                    status_code=401,
                )

            info = info_res.json()
            sub = info.get("sub")
            email = info.get("email")
            email_verified = info.get("email_verified") is True
            raw_name = info.get("name")
            name = raw_name if isinstance(raw_name, str) and raw_name.strip() else None
            if (
                not isinstance(sub, str)
                or not sub
                or not isinstance(email, str)
                or not email_verified
            ):
                raise DomainError(
                    code="GOOGLE_CODE_INVALID",
                    message="Tài khoản Google chưa xác minh email.",
                    status_code=401,
                )
            return GoogleUserInfo(sub=sub, email=email, email_verified=True, name=name)
