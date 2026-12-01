# Ba loại token: người dùng gọi /api/v1, Chat gọi /internal/v1, Social gọi Identity.
import os
import time
from uuid import UUID

import httpx
import jwt
from fastapi import Request

from .domain import SocialError, User, unauthenticated


class Tokens:
    def __init__(self):
        self.issuer = os.environ["SOCIAL_JWT_ISSUER"]
        self.user_key = os.environ["SOCIAL_USER_JWT_KEY"]
        self.internal_key = os.environ["SOCIAL_INTERNAL_JWT_KEY"]
        self.identity_key = os.environ["IDENTITY_INTERNAL_JWT_KEY"]

    def read_user_token(self, token):
        try:
            claims = jwt.decode(
                token,
                self.user_key,
                algorithms=["HS256"],
                audience="webchat",
                issuer=self.issuer,
                options={"require": ["sub", "username", "exp"]},
            )
            user_id = UUID(claims["sub"])
        except (jwt.InvalidTokenError, ValueError):
            raise unauthenticated()

        username = claims["username"]
        if not isinstance(username, str):
            raise unauthenticated()
        return User(user_id, username)

    def read_service_token(self, token):
        try:
            claims = jwt.decode(
                token,
                self.internal_key,
                algorithms=["HS256"],
                audience="social-internal",
                issuer=self.issuer,
                options={"require": ["sub", "exp"]},
            )
        except jwt.InvalidTokenError:
            raise unauthenticated()
        return claims["sub"]

    def make_identity_token(self):
        now = int(time.time())
        claims = {
            "iss": self.issuer,
            "aud": "identity-internal",
            "sub": "social",
            "iat": now,
            "exp": now + 60,
        }
        return jwt.encode(claims, self.identity_key, algorithm="HS256")


def get_bearer_token(request):
    header = request.headers.get("authorization", "")
    if not header.lower().startswith("bearer "):
        raise unauthenticated()

    token = header[len("bearer "):].strip()
    if token == "":
        raise unauthenticated()
    return token


async def current_user(request: Request):
    token = get_bearer_token(request)
    return request.app.state.tokens.read_user_token(token)


async def chat_service(request: Request):
    token = get_bearer_token(request)
    caller = request.app.state.tokens.read_service_token(token)
    if caller != "chat":
        raise SocialError("SERVICE_FORBIDDEN", 403, "Dịch vụ này không được gọi endpoint này.")
    return caller


def identity_unavailable():
    return SocialError("IDENTITY_UNAVAILABLE", 503, "Chưa kiểm tra được người dùng, vui lòng thử lại sau.")


class Identity:
    def __init__(self, http, tokens):
        self.http = http
        self.tokens = tokens

    async def find_user(self, user_id):
        headers = {"Authorization": "Bearer " + self.tokens.make_identity_token()}

        try:
            response = await self.http.get("/internal/v1/users/" + str(user_id), headers=headers)
        except httpx.HTTPError:
            raise identity_unavailable()

        if response.status_code == 404:
            return None
        if response.status_code != 200:
            raise identity_unavailable()

        try:
            data = response.json()
            username = data["username"]
        except (ValueError, KeyError, TypeError):
            raise identity_unavailable()

        if not isinstance(username, str):
            raise identity_unavailable()
        return User(user_id, username)
