import asyncio
import json
import time
from collections import defaultdict
from datetime import datetime, timezone
from uuid import UUID, uuid4

import asyncpg
from fastapi import WebSocket, WebSocketDisconnect, WebSocketException
from pydantic import ValidationError

from .application import send_message
from .domain import Authenticate, ChatError, Send, frames, unavailable
from .postgres import utc


class Peer:
    def __init__(self, socket):
        self.socket = socket
        self.lock = asyncio.Lock()
        self.rooms = set()
        self.user = None

    async def send(self, frame):
        async with self.lock:
            await self.socket.send_json(frame)


class Rooms:
    def __init__(self):
        self.members = defaultdict(set)

    def join(self, room, peer):
        self.members[room].add(peer)
        peer.rooms.add(room)

    def leave(self, room, peer):
        peer.rooms.discard(room)
        if room in self.members:
            self.members[room].discard(peer)
            if not self.members[room]:
                del self.members[room]

    def disconnect(self, peer):
        for room in list(peer.rooms):
            self.leave(room, peer)

    async def publish(self, room, event):
        async def deliver(peer):
            try:
                async with peer.lock:
                    if room in peer.rooms and time.time() < peer.user.expires:
                        await asyncio.wait_for(peer.socket.send_json(event), timeout=2)
            except (TimeoutError, WebSocketDisconnect, OSError, RuntimeError):
                self.disconnect(peer)
                try:
                    await peer.socket.close(code=1013)
                except (WebSocketDisconnect, OSError, RuntimeError):
                    pass

        await asyncio.gather(*(deliver(peer) for peer in tuple(self.members.get(room, ()))))


async def receive(socket):
    packet = await socket.receive()
    if packet["type"] == "websocket.disconnect":
        raise WebSocketDisconnect(packet["code"])
    raw = packet.get("text")
    if raw is None:
        raise WebSocketException(code=1003, reason="Expected a UTF-8 text frame.")
    if len(raw.encode("utf-8")) > 32 * 1024:
        raise WebSocketException(code=1009, reason="Message exceeds 32 KiB.")
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise ChatError("INVALID_FRAME", 422, "Invalid JSON.") from None


def request_id(data):
    try:
        return str(UUID(data["request_id"]))
    except (TypeError, KeyError, ValueError, AttributeError):
        return None


async def handle(state, peer, cmd):
    rid = str(cmd.request_id)
    if peer.user is None:
        if not isinstance(cmd, Authenticate):
            raise ChatError("UNAUTHENTICATED", 401, "Authenticate first.")
        peer.user = state.tokens.authenticate(cmd.access_token)
        await peer.send({"type": "session.ready", "request_id": rid, "user_id": str(peer.user.id),
                         "session_id": str(uuid4()), "expires_at": utc(datetime.fromtimestamp(peer.user.expires, timezone.utc))})
        return
    if isinstance(cmd, Authenticate):
        raise ChatError("ALREADY_AUTHENTICATED", 409, "Session already authenticated.")
    room = cmd.conversation_id
    if isinstance(cmd, Send):
        ack = await send_message(peer.user, cmd, room in peer.rooms, state.permissions, state.store)
        if not ack["replayed"]:
            state.wake.set()
        await peer.send(ack)
    elif cmd.type == "conversation.subscribe":
        try:
            await state.permissions.require(room, peer.user.id, "can_read")
        except ChatError as exc:
            if exc.code == "CONVERSATION_NOT_FOUND":
                state.rooms.leave(room, peer)
            raise
        # Register before taking the snapshot. Live deliveries wait behind the subscribed reply.
        async with peer.lock:
            state.rooms.join(room, peer)
            try:
                latest = await state.store.latest(room)
                await peer.socket.send_json({"type": "conversation.subscribed", "request_id": rid,
                                             "conversation_id": str(room), "latest_seq": latest})
            except (Exception, asyncio.CancelledError):
                state.rooms.leave(room, peer)
                raise
    else:
        state.rooms.leave(room, peer)
        await peer.send({"type": "conversation.unsubscribed", "request_id": rid, "conversation_id": str(room)})


async def chat_socket(socket: WebSocket):
    await socket.accept()
    state = socket.app.state
    peer = Peer(socket)
    try:
        while True:
            rid = None
            deadline = 5 if peer.user is None else max(0, peer.user.expires - time.time())
            try:
                timer = asyncio.timeout(deadline)
                async with timer:
                    data = await receive(socket)
                    rid = request_id(data)
                    cmd = frames.validate_python(data)
                    await handle(state, peer, cmd)
                continue
            except TimeoutError:
                if timer.expired():
                    waiting_for_auth = peer.user is None
                    reason = "Authentication deadline expired." if waiting_for_auth else "Access token expired."
                    await peer.send(ChatError("UNAUTHENTICATED", 401, reason).frame(rid))
                    await socket.close(code=4408 if waiting_for_auth else 4401)
                    return
                error = unavailable()
            except ValidationError:
                error = ChatError("INVALID_FRAME", 422, "Frame does not match AsyncAPI.")
            except ChatError as exc:
                error = exc
            except (asyncpg.PostgresError, OSError):
                error = unavailable()
            await peer.send(error.frame(rid))
            if peer.user is None:
                await socket.close(code=4401 if error.code == "UNAUTHENTICATED" else 1008)
                return
    except (WebSocketDisconnect, OSError):
        pass
    finally:
        state.rooms.disconnect(peer)
