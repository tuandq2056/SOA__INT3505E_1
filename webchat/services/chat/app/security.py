import asyncio
import os
import time
from uuid import UUID

import httpx
import jwt

from .domain import ChatError, User


class Tokens:
    def __init__(self):
        self.user_key = os.environ["CHAT_USER_JWT_KEY"]
        self.service_key = os.environ["CHAT_SERVICE_JWT_KEY"]
        self.issuer = os.environ["CHAT_JWT_ISSUER"]

    def authenticate(self, token: str) -> User:
        try:
            claims = jwt.decode(token, self.user_key, algorithms=["HS256"], audience="webchat",
                                issuer=self.issuer, options={"require": ["sub", "username", "exp"]})
            if not isinstance(claims["username"], str) or type(claims["exp"]) is not int:
                raise ValueError("Invalid claims")
            return User(UUID(claims["sub"]), claims["username"], claims["exp"])
        except (jwt.InvalidTokenError, ValueError, TypeError, OverflowError):
            raise ChatError("UNAUTHENTICATED", 401, "Invalid or expired access token.") from None

    def service_token(self):
        now = int(time.time())
        return jwt.encode({"iss": self.issuer, "aud": "social-internal", "sub": "chat",
                           "iat": now, "exp": now + 60}, self.service_key, algorithm="HS256")


class SocialPermissions:
    def __init__(self, http: httpx.AsyncClient, tokens: Tokens):
        self.http = http
        self.tokens = tokens

    async def require(self, room: UUID, user: UUID, permission: str):
        path = f"/internal/v1/conversations/{room}/members/{user}/permissions"
        try:
            async with asyncio.timeout(1.5):
                response = await self.http.get(path, headers={"Authorization": f"Bearer {self.tokens.service_token()}"})
            if response.status_code == 404:
                raise ChatError("CONVERSATION_NOT_FOUND", 404, "Conversation not found.")
            response.raise_for_status()
            policy = response.json()
            if not isinstance(policy, dict) or any(type(policy.get(key)) is not bool for key in ("can_read", "can_send")):
                raise ValueError("Invalid permissions response")
        except (httpx.HTTPError, ValueError, TimeoutError):
            raise ChatError("SOCIAL_UNAVAILABLE", 503, "Could not verify permissions with Social.") from None
        if not policy["can_read"]:
            raise ChatError("CONVERSATION_NOT_FOUND", 404, "Conversation not found.")
        if not policy[permission]:
            raise ChatError("FRIENDSHIP_REQUIRED", 403, "Sending requires an active friendship.")
