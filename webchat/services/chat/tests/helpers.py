import asyncio
import json
import os
import time
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
import jwt
from websockets.asyncio.client import connect

HTTP = "http://gateway:8080"
WS = "ws://gateway:8080/ws/v1/chat"


def identity(ttl=3600):
    user = str(uuid4())
    token = jwt.encode({"iss": os.environ["CHAT_JWT_ISSUER"], "sub": user, "username": "u_" + user[:8],
                        "exp": int(time.time()) + ttl, "aud": "webchat"}, os.environ["CHAT_USER_JWT_KEY"])
    return user, token


async def policy(room, user, **values):
    async with httpx.AsyncClient() as http:
        response = await http.put(f"{os.environ['SOCIAL_BASE_URL']}/fixtures/{room}/{user}", json=values)
        response.raise_for_status()


def frame(event, **data):
    return {"type": event, "request_id": str(uuid4()), **data}


def send_frame(room, text="Chào bạn", **overrides):
    args = {"conversation_id": str(room), "client_message_id": str(uuid4()), "content": {"type": "text", "text": text}}
    args.update(overrides)
    return frame("message.send", **args)


async def receive(ws):
    return json.loads(await asyncio.wait_for(ws.recv(), 4))


async def exchange(ws, payload):
    await ws.send(json.dumps(payload))
    reply = await receive(ws)
    assert reply["request_id"] == payload["request_id"]
    return reply


@asynccontextmanager
async def session(token, room=None):
    async with connect(WS) as ws:
        ready = await exchange(ws, frame("session.authenticate", access_token=token))
        assert ready["type"] == "session.ready"
        if room:
            subscribed = await exchange(ws, frame("conversation.subscribe", conversation_id=str(room)))
            assert subscribed["type"] == "conversation.subscribed"
        yield ws


async def new_delivery(ws):
    frames = [await receive(ws), await receive(ws)]
    assert {f["type"] for f in frames} == {"message.ack", "message.created"}
    ack = next(f for f in frames if f["type"] == "message.ack")
    assert all(f["message"] == ack["message"] for f in frames)
    assert ack["replayed"] is False
    return ack
