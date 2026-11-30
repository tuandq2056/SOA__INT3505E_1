import json
import asyncio
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
import yaml
from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

from app.security import Tokens
from tests.helpers import HTTP, WS, exchange, frame, identity, policy, receive, send_frame, session

ROOT = Path("/contracts")
DOCS = {p.name: yaml.safe_load(p.read_text()) for p in ROOT.glob("*.yaml")}
REGISTRY = Registry().with_resources(
    ((ROOT / name).as_uri(), Resource.from_contents(doc, default_specification=DRAFT202012))
    for name, doc in DOCS.items()
)


def validate(name, path, data):
    schema = {"$ref": (ROOT / name).as_uri() + "#/components/" + path}
    Draft202012Validator(schema, registry=REGISTRY, format_checker=FormatChecker()).validate(data)


def check_frame(data):
    for name in ["asyncapi.yaml", "asyncapi.bundled.yaml"]:
        key, spec = next((key, spec) for key, spec in DOCS[name]["components"]["messages"].items()
                         if spec["name"] == data["type"])
        path = f"messages/{key}/payload"
        if "schemaFormat" in spec["payload"]:
            path += "/schema"
        validate(name, path, data)


async def assert_closed(ws, code):
    with pytest.raises(ConnectionClosed) as closed:
        await asyncio.wait_for(ws.recv(), timeout=2)
    assert closed.value.rcvd is not None and closed.value.rcvd.code == code


@pytest.mark.asyncio
async def test_all_ten_events_against_source_and_bundle():
    room, (user, token) = str(uuid4()), identity()
    await policy(room, user, can_read=True, can_send=True)
    async with connect(WS) as ws:
        for cmd, expected in [(frame("session.authenticate", access_token=token), "session.ready"),
                              (frame("conversation.subscribe", conversation_id=room), "conversation.subscribed")]:
            check_frame(cmd)
            reply = await exchange(ws, cmd)
            check_frame(reply)
            assert reply["type"] == expected
        cmd = send_frame(room)
        check_frame(cmd)
        await ws.send(json.dumps(cmd))
        replies = [await receive(ws), await receive(ws)]
        assert {msg["type"] for msg in replies} == {"message.ack", "message.created"}
        for msg in replies:
            check_frame(msg)
            validate("openapi.yaml", "schemas/Message", msg["message"])
        leave = frame("conversation.unsubscribe", conversation_id=room)
        check_frame(leave)
        check_frame(await exchange(ws, leave))
        denied = await exchange(ws, cmd)
        check_frame(denied)
        assert denied["code"] == "NOT_SUBSCRIBED"


@pytest.mark.asyncio
async def test_auth_errors_and_gateway_boundary():
    async with connect(WS) as ws:
        denied = await exchange(ws, send_frame(uuid4()))
        check_frame(denied)
        assert denied["code"] == "UNAUTHENTICATED"
        await assert_closed(ws, 4401)
    async with httpx.AsyncClient(base_url=HTTP) as client:
        room = uuid4()
        assert (await client.get(f"/internal/v1/conversations/{room}/members/{uuid4()}/permissions")).status_code == 404
        reply = await client.post(f"/api/v1/conversations/{room}/attachments")
        assert reply.status_code == 401
        validate("openapi.yaml", "schemas/ErrorResponse", reply.json())


@pytest.mark.asyncio
async def test_authentication_deadline():
    started = asyncio.get_running_loop().time()
    async with connect(WS) as ws:
        error = json.loads(await asyncio.wait_for(ws.recv(), timeout=7))
        assert asyncio.get_running_loop().time() - started >= 4.9
        check_frame(error)
        assert error["code"] == "UNAUTHENTICATED" and error["request_id"] is None
        await assert_closed(ws, 4408)


@pytest.mark.asyncio
@pytest.mark.parametrize("credential", ["invalid", "expired", "service"])
async def test_authenticate_rejects_token(credential):
    tokens = {"invalid": "invalid-token", "expired": identity(ttl=-1)[1], "service": Tokens().service_token()}
    async with connect(WS) as ws:
        error = await exchange(ws, frame("session.authenticate", access_token=tokens[credential]))
        check_frame(error)
        assert error["code"] == "UNAUTHENTICATED"
        await assert_closed(ws, 4401)


@pytest.mark.asyncio
async def test_ready_session_closes_at_token_expiry():
    async with session(identity(ttl=3)[1]) as ws:
        assert (await receive(ws))["code"] == "UNAUTHENTICATED"
        await assert_closed(ws, 4401)


@pytest.mark.asyncio
async def test_binary_frame_closes_socket():
    async with connect(WS) as ws:
        await ws.send(b"{}")
        await assert_closed(ws, 1003)


@pytest.mark.asyncio
async def test_frame_size_in_utf8_bytes():
    async with connect(WS) as ws:
        auth = json.dumps(frame("session.authenticate", access_token=identity()[1]))
        await ws.send(auth.ljust(32 * 1024))
        assert (await receive(ws))["type"] == "session.ready"
        # Exactly 32769 UTF-8 bytes, despite having only 16386 code points.
        await ws.send('"' + 'é' * 16383 + 'x"')
        await assert_closed(ws, 1009)


@pytest.mark.asyncio
async def test_read_permission_required_on_every_subscribe():
    room, (user, token) = str(uuid4()), identity()
    async with session(token) as ws:
        for can_read in (False, True, False):
            await policy(room, user, can_read=can_read, can_send=False)
            reply = await exchange(ws, frame("conversation.subscribe", conversation_id=room))
            check_frame(reply)
            if can_read:
                assert reply["type"] == "conversation.subscribed" and reply["latest_seq"] == 0
            else:
                assert reply["type"] == "error" and reply["code"] == "CONVERSATION_NOT_FOUND"
                assert (await exchange(ws, send_frame(room)))["code"] == "NOT_SUBSCRIBED"
