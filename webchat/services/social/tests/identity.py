import os
from uuid import UUID

import jwt
from fastapi import FastAPI, Header, HTTPException

app = FastAPI()
users = {}


@app.put("/fixtures/users/{user_id}")
def add_user(user_id: UUID, user: dict):
    users[user_id] = user["username"]


@app.get("/internal/v1/users/{user_id}")
def get_user(user_id: UUID, authorization: str = Header(default="")):
    token = authorization.replace("Bearer ", "")

    try:
        claims = jwt.decode(
            token,
            os.environ["IDENTITY_INTERNAL_JWT_KEY"],
            algorithms=["HS256"],
            audience="identity-internal",
            issuer=os.environ["SOCIAL_JWT_ISSUER"],
            options={"require": ["sub", "exp"]},
        )
    except jwt.InvalidTokenError:
        raise HTTPException(401)

    if claims["sub"] != "social":
        raise HTTPException(403)
    if user_id not in users:
        raise HTTPException(404)

    return {"id": str(user_id), "username": users[user_id]}
