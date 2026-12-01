from typing import Protocol
from uuid import UUID

from .domain import ChatError, Send, User


class PermissionReader(Protocol):
    async def require(self, room: UUID, user: UUID, permission: str) -> None: ...


class MessageStore(Protocol):
    async def save(self, user: User, command: Send) -> tuple[dict, bool]: ...


async def send_message(user: User, command: Send, subscribed: bool,
                       permissions: PermissionReader, store: MessageStore) -> dict:
    if not subscribed:
        raise ChatError("NOT_SUBSCRIBED", 403, "Subscribe to this conversation first.")
    await permissions.require(command.conversation_id, user.id, "can_send")
    message, replayed = await store.save(user, command)
    return {"type": "message.ack", "request_id": str(command.request_id),
            "message": message, "replayed": replayed}
