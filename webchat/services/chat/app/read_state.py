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


@router.post("/open", response_model=OpenReadState, operation_id="openConversationReadState")
async def open_conversation(request: Request, conversation_id: UUID, user: ReadMember, visit: ConversationVisit):
    return await request.app.state.store.open_conversation(conversation_id, user.id, visit.visit_id)


class ReadStateUpdate(Model):
    through_seq: int = Field(strict=True, ge=0, le=9007199254740991)


@router.get("", response_model=ReadState, operation_id="getReadState")
async def get_read_state(request: Request, conversation_id: UUID, user: ReadMember):
    return await request.app.state.store.read_state(conversation_id, user.id)


@router.put("", response_model=ReadState, operation_id="putReadState")
async def put_read_state(request: Request, conversation_id: UUID, user: ReadMember, update: ReadStateUpdate):
    return await request.app.state.store.advance_read_state(conversation_id, user.id, update.through_seq)
