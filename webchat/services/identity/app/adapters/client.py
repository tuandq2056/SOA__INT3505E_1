"""Consumer client adapter for services and callers plugging into Identity."""

from dataclasses import dataclass
from typing import Any

import httpx

from app.domain.security import sign_jwt


@dataclass(frozen=True, slots=True)
class PublicUserDTO:
    id: str
    username: str


@dataclass(frozen=True, slots=True)
class AuthTokenDTO:
    access_token: str
    token_type: str
    expires_in: int
    user: PublicUserDTO


class IdentityClientError(Exception):
    """Error raised when calling Identity's HTTP adapter fails."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class IdentityClientAdapter:
    """Reusable HTTP client adapter for external/internal callers of Identity.

    Any service (such as Social) or automated caller sending requests to Identity
    can plug into this adapter instead of hand-crafting HTTP paths, service JWTs,
    or error parsing.
    """

    def __init__(
        self,
        http: httpx.AsyncClient,
        service_jwt_secret: str | None = None,
        caller_service: str = "social",
        issuer: str = "webchat-identity",
    ) -> None:
        self._http = http
        self._service_jwt_secret = service_jwt_secret
        self._caller_service = caller_service
        self._issuer = issuer

    def _make_service_token(self, now: int | None = None) -> str:
        if not self._service_jwt_secret:
            raise ValueError("service_jwt_secret is required for internal Identity lookups.")
        import time

        issued_at = int(time.time()) if now is None else now
        return sign_jwt(
            {
                "iss": self._issuer,
                "aud": "identity-internal",
                "sub": self._caller_service,
                "iat": issued_at,
                "exp": issued_at + 60,
            },
            self._service_jwt_secret,
        )

    @staticmethod
    def _raise_for_error(response: httpx.Response) -> None:
        try:
            body: dict[str, Any] = response.json()
            err = body.get("error", {})
            code = str(err.get("code", "HTTP_ERROR"))
            message = str(err.get("message", response.text))
        except ValueError:
            code = "HTTP_ERROR"
            message = response.text
        raise IdentityClientError(response.status_code, code, message)

    async def register(self, username: str, password: str) -> PublicUserDTO:
        response = await self._http.post(
            "/api/v1/auth/register",
            json={"username": username, "password": password},
        )
        if response.status_code != 201:
            self._raise_for_error(response)
        data = response.json()
        return PublicUserDTO(id=data["id"], username=data["username"])

    async def login(self, username: str, password: str) -> AuthTokenDTO:
        response = await self._http.post(
            "/api/v1/auth/login",
            json={"username": username, "password": password},
        )
        if response.status_code != 200:
            self._raise_for_error(response)
        data = response.json()
        user_data = data["user"]
        return AuthTokenDTO(
            access_token=data["access_token"],
            token_type=data["token_type"],
            expires_in=int(data["expires_in"]),
            user=PublicUserDTO(id=user_data["id"], username=user_data["username"]),
        )

    async def get_me(self, access_token: str) -> PublicUserDTO:
        response = await self._http.get(
            "/api/v1/users/me",
            headers={"Authorization": f"Bearer {access_token}"},
        )
        if response.status_code != 200:
            self._raise_for_error(response)
        data = response.json()
        return PublicUserDTO(id=data["id"], username=data["username"])

    async def lookup_by_username(self, access_token: str, username: str) -> PublicUserDTO:
        response = await self._http.get(
            f"/api/v1/users/by-username/{username}",
            headers={"Authorization": f"Bearer {access_token}"},
        )
        if response.status_code != 200:
            self._raise_for_error(response)
        data = response.json()
        return PublicUserDTO(id=data["id"], username=data["username"])

    async def internal_get_user(self, user_id: str) -> PublicUserDTO | None:
        token = self._make_service_token()
        response = await self._http.get(
            f"/internal/v1/users/{user_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        if response.status_code == 404:
            return None
        if response.status_code != 200:
            self._raise_for_error(response)
        data = response.json()
        return PublicUserDTO(id=data["id"], username=data["username"])
