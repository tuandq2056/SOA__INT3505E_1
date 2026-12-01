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


class ReadStateUpdate(Model):
    through_seq: int = Field(strict=True, ge=0, le=9007199254740991)


@router.get("", response_model=ReadState, operation_id="getReadState")
async def get_read_state(request: Request, conversation_id: UUID, user: ReadMember):
    return await request.app.state.store.read_state(conversation_id, user.id)


@router.put("", response_model=ReadState, operation_id="putReadState")
async def put_read_state(request: Request, conversation_id: UUID, user: ReadMember, update: ReadStateUpdate):
    return await request.app.state.store.advance_read_state(conversation_id, user.id, update.through_seq)
