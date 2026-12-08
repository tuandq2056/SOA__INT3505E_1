from uuid import UUID

from fastapi import APIRouter, Request
from pydantic import Field

from .domain import Model
from .security import ReadMember


router = APIRouter(prefix="/api/v1/conversations/{conversation_id}/read-state")


class ReadState(Model):
    last_read_seq: int
    latest_seq: int
    unread_text_count: int


class ConversationVisit(Model):
    visit_id: UUID


class OpenReadState(ReadState):
    opened_unread_count: int


class PeerReadReceipt(Model):
    peer_last_read_seq: int


async def _publish_read_update(request: Request, conversation_id: UUID, user_id: UUID, last_read_seq: int) -> None:
    rooms = getattr(request.app.state, "rooms", None)
    if rooms is not None and last_read_seq > 0:
        await rooms.publish(
            conversation_id,
            {
                "type": "read_state.updated",
                "conversation_id": str(conversation_id),
                "reader_id": str(user_id),
                "last_read_seq": last_read_seq,
            },
        )


@router.post("/open", response_model=OpenReadState, operation_id="openConversationReadState")
async def open_conversation(request: Request, conversation_id: UUID, user: ReadMember, visit: ConversationVisit):
    result = await request.app.state.store.open_conversation(conversation_id, user.id, visit.visit_id)
    await _publish_read_update(request, conversation_id, user.id, result["last_read_seq"])
    return result


class ReadStateUpdate(Model):
    through_seq: int = Field(strict=True, ge=0, le=9007199254740991)


@router.get("", response_model=ReadState, operation_id="getReadState")
async def get_read_state(request: Request, conversation_id: UUID, user: ReadMember):
    return await request.app.state.store.read_state(conversation_id, user.id)


@router.get("/receipt", response_model=PeerReadReceipt, operation_id="getPeerReadReceipt")
async def get_peer_read_receipt(request: Request, conversation_id: UUID, user: ReadMember):
    return await request.app.state.store.peer_read_receipt(conversation_id, user.id)


@router.put("", response_model=ReadState, operation_id="putReadState")
async def put_read_state(request: Request, conversation_id: UUID, user: ReadMember, update: ReadStateUpdate):
    result = await request.app.state.store.advance_read_state(conversation_id, user.id, update.through_seq)
    await _publish_read_update(request, conversation_id, user.id, result["last_read_seq"])
    return result
