"""Private HTTP fixture. Each test controls permissions for its own random room."""
import os
from uuid import UUID

import jwt
from fastapi import FastAPI, Header, HTTPException

app = FastAPI()
policies = {}


@app.put("/fixtures/{room}/{user}")
def set_policy(room: UUID, user: UUID, policy: dict):
    policies[room, user] = policy


@app.get("/internal/v1/conversations/{room}/members/{user}/permissions")
def permissions(room: UUID, user: UUID, authorization: str = Header(default="")):
    try:
        token = authorization.removeprefix("Bearer ")
        claims = jwt.decode(token, os.environ["CHAT_SERVICE_JWT_KEY"], algorithms=["HS256"], audience="social-internal",
                            issuer=os.environ["CHAT_JWT_ISSUER"], options={"require": ["exp", "sub"]})
        if claims["sub"] != "chat":
            raise HTTPException(403)
    except jwt.InvalidTokenError:
        raise HTTPException(401) from None
    policy = policies.get((room, user), {"status": 404})
    if "status" in policy:
        raise HTTPException(policy["status"])
    return policy
