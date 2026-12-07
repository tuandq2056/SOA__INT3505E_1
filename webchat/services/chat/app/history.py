from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Query, Request
from pydantic import StringConstraints

from .domain import ChatError, Model
from .security import ReadMember


router = APIRouter(prefix="/api/v1/conversations/{conversation_id}/messages")
SeqCursor = Annotated[int | None, Query(ge=0, le=9007199254740991)]
PageLimit = Annotated[int, Query(ge=1, le=100)]
SearchQuery = Annotated[str, Query(), StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class MessagePage(Model):
    items: list[dict]
    has_more: bool


@router.get("", response_model=MessagePage, operation_id="listMessages")
async def list_messages(request: Request, conversation_id: UUID, user: ReadMember,
                        limit: PageLimit = 30,
                        before_seq: SeqCursor = None, after_seq: SeqCursor = None,
                        through_seq: SeqCursor = None):
    if before_seq is not None and after_seq is not None:
        raise ChatError("INVALID_RANGE", 422, "Use only one of before_seq and after_seq.")
    if through_seq is not None and (after_seq is None or through_seq < after_seq):
        raise ChatError("INVALID_RANGE", 422, "through_seq requires after_seq and must be at least after_seq.")
    return await request.app.state.store.message_page(conversation_id, limit, before_seq, after_seq, through_seq)


@router.get("/search", response_model=MessagePage, operation_id="searchMessages")
async def search_messages(request: Request, conversation_id: UUID, user: ReadMember,
                          q: SearchQuery, limit: PageLimit = 30, before_seq: SeqCursor = None):
    return await request.app.state.store.search_messages(conversation_id, q, limit, before_seq)
