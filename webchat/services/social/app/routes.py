from datetime import datetime
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import JSONResponse, Response

from .domain import (
    FriendRequestCreate,
    FriendRequestDecision,
    GroupCreate,
    GroupMembersAdd,
    SocialError,
    User,
    conversation_not_found,
    decode_cursor,
    encode_cursor,
    group_request_hash,
    invalid_cursor,
    unavailable,
)
from .postgres import conversation_to_json, friend_request_to_json
from .security import chat_service, current_user

public = APIRouter(prefix="/api/v1", tags=["Social"])
internal = APIRouter(prefix="/internal/v1", tags=["Internal"])


@internal.get("/conversations/{conversation_id}/members/{user_id}/permissions")
async def internal_get_permissions(
    request: Request,
    conversation_id: UUID,
    user_id: UUID,
    caller_service: str = Depends(chat_service),
):
    store = request.app.state.store

    conversation_type = await store.get_type_if_member(conversation_id, user_id)
    if conversation_type is None:
        raise conversation_not_found()

    if conversation_type == "group":
        return {"can_read": True, "can_send": True}

    person_a, person_b = await store.get_direct_chat_people(conversation_id)
    still_friends = await store.are_friends(person_a, person_b)
    return {"can_read": True, "can_send": still_friends}


@public.post("/friend-requests")
async def create_friend_request(
    request: Request,
    body: FriendRequestCreate,
    caller: User = Depends(current_user),
):
    store = request.app.state.store
    identity = request.app.state.identity

    if body.recipient_id == caller.id:
        raise SocialError("SELF_INVITE", 422, "Không thể tự kết bạn với chính mình.")

    recipient = await identity.find_user(body.recipient_id)
    if recipient is None:
        raise SocialError("USER_NOT_FOUND", 404, "Không tìm thấy người nhận.")

    if await store.are_friends(caller.id, recipient.id):
        raise SocialError("ALREADY_FRIENDS", 409, "Hai người đã là bạn.")

    await store.save_user(caller)
    await store.save_user(recipient)

    new_id = await store.insert_friend_request(caller.id, recipient.id)
    if new_id is not None:
        invite = await store.get_friend_request(new_id)
        return JSONResponse(invite, status_code=201)

    pending = await store.get_pending_request(caller.id, recipient.id)
    if pending is None:
        raise unavailable()

    if pending["sender"]["id"] == str(caller.id):
        return pending

    raise SocialError("INCOMING_REQUEST_EXISTS", 409, "Người này đã gửi lời mời cho bạn.", related_id=pending["id"])


@public.get("/friend-requests")
async def list_friend_requests(
    request: Request,
    direction: Literal["incoming", "outgoing"] = "incoming",
    status: Literal["pending", "accepted", "declined", "cancelled"] = "pending",
    limit: int = Query(30, ge=1, le=100),
    cursor: str | None = Query(None),
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    after_time = None
    after_id = None
    if cursor is not None:
        values = decode_cursor(cursor, 2)
        try:
            after_time = datetime.fromisoformat(values[0])
            after_id = UUID(values[1])
        except ValueError:
            raise invalid_cursor()

    rows = await store.list_friend_requests(caller.id, direction, status, limit + 1, after_time, after_id)

    has_next_page = len(rows) > limit
    if has_next_page:
        rows = rows[:limit]

    items = []
    for row in rows:
        items.append(friend_request_to_json(row))

    next_cursor = None
    if has_next_page:
        last_row = rows[-1]
        next_cursor = encode_cursor([last_row["created_at"], last_row["id"]])

    return {"items": items, "next_cursor": next_cursor}


@public.patch("/friend-requests/{request_id}")
async def decide_friend_request(
    request: Request,
    request_id: UUID,
    body: FriendRequestDecision,
    caller: User = Depends(current_user),
):
    store = request.app.state.store
    decision = body.status

    async with store.pool.acquire() as db:
        async with db.transaction():
            invite = await store.lock_friend_request(db, request_id)
            if invite is None:
                raise SocialError("REQUEST_NOT_FOUND", 404, "Không tìm thấy lời mời.")

            is_sender = invite["sender_id"] == caller.id
            is_recipient = invite["recipient_id"] == caller.id
            if not is_sender and not is_recipient:
                raise SocialError("REQUEST_NOT_FOUND", 404, "Không tìm thấy lời mời.")

            if decision == "cancelled":
                if not is_sender:
                    raise SocialError("ACTION_FORBIDDEN", 403, "Chỉ người gửi được hủy lời mời.")
            else:
                if not is_recipient:
                    raise SocialError("ACTION_FORBIDDEN", 403, "Chỉ người nhận được chấp nhận hoặc từ chối.")

            if invite["status"] != "pending" and invite["status"] != decision:
                raise SocialError("REQUEST_CLOSED", 409, "Lời mời đã được xử lý.")

            if invite["status"] == "pending":
                await store.set_request_status(db, request_id, decision)
                if decision == "accepted":
                    await store.add_friendship(db, invite["sender_id"], invite["recipient_id"])

    return await store.get_friend_request(request_id)


@public.get("/friends")
async def list_friends(
    request: Request,
    limit: int = Query(30, ge=1, le=100),
    cursor: str | None = Query(None),
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    after_name = None
    after_id = None
    if cursor is not None:
        values = decode_cursor(cursor, 2)
        after_name = values[0]
        try:
            after_id = UUID(values[1])
        except ValueError:
            raise invalid_cursor()

    rows = await store.list_friends(caller.id, limit + 1, after_name, after_id)

    has_next_page = len(rows) > limit
    if has_next_page:
        rows = rows[:limit]

    items = []
    for row in rows:
        items.append({"id": str(row["id"]), "username": row["username"]})

    next_cursor = None
    if has_next_page:
        last_row = rows[-1]
        next_cursor = encode_cursor([last_row["username"], last_row["id"]])

    return {"items": items, "next_cursor": next_cursor}


@public.delete("/friends/{friend_id}", status_code=204)
async def delete_friend(
    request: Request,
    friend_id: UUID,
    caller: User = Depends(current_user),
):
    store = request.app.state.store
    await store.remove_friendship(caller.id, friend_id)
    return Response(status_code=204)


@public.put("/conversations/direct/{friend_id}")
async def put_direct_conversation(
    request: Request,
    friend_id: UUID,
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    if friend_id == caller.id:
        raise SocialError("SELF_CONVERSATION", 422, "Không thể tự mở chat với chính mình.")

    async with store.pool.acquire() as db:
        async with db.transaction():
            is_friend = await store.lock_friendship(db, caller.id, friend_id)
            if not is_friend:
                raise SocialError("FRIENDSHIP_REQUIRED", 403, "Hai người chưa là bạn.")

            conversation_id = await store.find_direct_conversation(db, caller.id, friend_id)
            created = False
            if conversation_id is None:
                conversation_id = await store.create_direct_conversation(db, caller.id, friend_id)
                created = True

    row = await store.get_conversation(store.pool, conversation_id, caller.id)
    conversation = conversation_to_json(row)
    if created:
        return JSONResponse(conversation, status_code=201)
    return conversation


@public.post("/conversations/groups")
async def create_group_conversation(
    request: Request,
    body: GroupCreate,
    idempotency_key: UUID = Header(),
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    name = body.name.strip()
    if len(name) < 1 or len(name) > 80:
        raise SocialError(
            "VALIDATION_ERROR",
            422,
            "Tên nhóm phải có từ 1 đến 80 ký tự.",
            fields=[{"field": "name", "reason": "Sau khi bỏ khoảng trắng hai đầu, tên phải có từ 1 đến 80 ký tự."}],
        )

    # PostgreSQL không lưu được ký tự NUL, phải chặn ở đây để trả 422 thay vì 503.
    if "\x00" in name:
        raise SocialError(
            "VALIDATION_ERROR",
            422,
            "Tên nhóm có ký tự không hợp lệ.",
            fields=[{"field": "name", "reason": "Tên không được chứa ký tự NUL."}],
        )

    member_ids = body.member_ids
    if len(member_ids) < 2 or len(member_ids) > 49:
        raise SocialError("INVALID_MEMBERS", 422, "Nhóm cần từ 2 đến 49 thành viên, không tính người tạo.")

    checked_ids = []
    for member_id in member_ids:
        if member_id in checked_ids:
            raise SocialError("INVALID_MEMBERS", 422, "Danh sách thành viên bị trùng.")
        checked_ids.append(member_id)

    if caller.id in member_ids:
        raise SocialError("INVALID_MEMBERS", 422, "Người tạo tự vào nhóm, không cần thêm chính mình.")

    request_hash = group_request_hash(name, member_ids)

    async with store.pool.acquire() as db:
        async with db.transaction():
            # Key quá 24 giờ thì bỏ, nên gửi lại key cũ sẽ được coi như key mới.
            await store.delete_expired_keys(db, caller.id)

            # Giữ chỗ key trước; request cùng key gửi cùng lúc sẽ phải chờ ở đây.
            is_new_key = await store.claim_idempotency_key(db, caller.id, idempotency_key, request_hash)
            if not is_new_key:
                saved = await store.get_idempotency_key(db, caller.id, idempotency_key)
                if saved["request_hash"] != request_hash:
                    raise SocialError("IDEMPOTENCY_CONFLICT", 409, "Key này đã dùng cho một yêu cầu tạo nhóm khác.")
                return JSONResponse(saved["response"], status_code=200)

            # Khóa các dòng bạn bè để không ai hủy kết bạn giữa chừng.
            friend_count = await store.lock_friends_among(db, caller.id, member_ids)
            # Danh sách đã không trùng, nên đếm đủ số bạn nghĩa là ai cũng là bạn.
            if friend_count != len(member_ids):
                raise SocialError("FRIENDSHIP_REQUIRED", 403, "Chỉ được thêm bạn bè vào nhóm.")

            conversation_id = await store.create_group_conversation(db, caller.id, name, member_ids)
            row = await store.get_conversation(db, conversation_id, caller.id)
            group = conversation_to_json(row)
            await store.save_idempotency_response(db, caller.id, idempotency_key, group)

    return JSONResponse(group, status_code=201)


@public.get("/conversations")
async def list_conversations(
    request: Request,
    limit: int = Query(30, ge=1, le=100),
    cursor: str | None = Query(None),
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    after_time = None
    after_id = None
    if cursor is not None:
        values = decode_cursor(cursor, 2)
        try:
            after_time = datetime.fromisoformat(values[0])
            after_id = UUID(values[1])
        except ValueError:
            raise invalid_cursor()

    rows = await store.list_conversations(caller.id, limit + 1, after_time, after_id)

    has_next_page = len(rows) > limit
    if has_next_page:
        rows = rows[:limit]

    items = []
    for row in rows:
        items.append(conversation_to_json(row))

    next_cursor = None
    if has_next_page:
        last_row = rows[-1]
        next_cursor = encode_cursor([last_row["created_at"], last_row["id"]])

    return {"items": items, "next_cursor": next_cursor}


@public.get("/conversations/{conversation_id}")
async def get_conversation(
    request: Request,
    conversation_id: UUID,
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    row = await store.get_conversation(store.pool, conversation_id, caller.id)
    if row is None:
        raise conversation_not_found()
    return conversation_to_json(row)


@public.get("/conversations/{conversation_id}/members")
async def list_conversation_members(
    request: Request,
    conversation_id: UUID,
    limit: int = Query(30, ge=1, le=100),
    cursor: str | None = Query(None),
    caller: User = Depends(current_user),
):
    store = request.app.state.store

    conversation_type = await store.get_type_if_member(conversation_id, caller.id)
    if conversation_type is None:
        raise conversation_not_found()

    after_name = None
    after_id = None
    if cursor is not None:
        values = decode_cursor(cursor, 2)
        after_name = values[0]
        try:
            after_id = UUID(values[1])
        except ValueError:
            raise invalid_cursor()

    rows = await store.list_conversation_members(conversation_id, limit + 1, after_name, after_id)

    has_next_page = len(rows) > limit
    if has_next_page:
        rows = rows[:limit]

    items = []
    for row in rows:
        items.append({"id": str(row["id"]), "username": row["username"]})

    next_cursor = None
    if has_next_page:
        last_row = rows[-1]
        next_cursor = encode_cursor([last_row["username"], last_row["id"]])

    return {"items": items, "next_cursor": next_cursor}


@public.post("/conversations/{conversation_id}/members")
async def add_group_members(
    request: Request,
    conversation_id: UUID,
    body: GroupMembersAdd,
    caller: User = Depends(current_user),
):
    store = request.app.state.store
    member_ids = body.member_ids

    if len(member_ids) < 1 or len(member_ids) > 49:
        raise SocialError("INVALID_MEMBERS", 422, "Cần chọn từ 1 đến 49 bạn bè để thêm vào nhóm.")

    checked_ids: list[UUID] = []
    for member_id in member_ids:
        if member_id in checked_ids:
            raise SocialError("INVALID_MEMBERS", 422, "Danh sách thành viên bị trùng.")
        checked_ids.append(member_id)

    if caller.id in checked_ids:
        raise SocialError("INVALID_MEMBERS", 422, "Bạn đã là thành viên của nhóm.")

    async with store.pool.acquire() as db:
        async with db.transaction():
            locked = await store.lock_group_for_member_add(db, conversation_id, caller.id)
            if locked is None:
                raise conversation_not_found()

            conversation_type, existing_ids = locked
            if conversation_type != "group":
                raise SocialError("VALIDATION_ERROR", 422, "Chỉ có thể thêm bạn vào cuộc trò chuyện nhóm.")

            new_ids = [member_id for member_id in checked_ids if member_id not in existing_ids]
            if len(existing_ids) + len(new_ids) > 50:
                raise SocialError("INVALID_MEMBERS", 422, "Nhóm tối đa 50 thành viên.")

            friend_count = await store.lock_friends_among(db, caller.id, checked_ids)
            if friend_count != len(checked_ids):
                raise SocialError("FRIENDSHIP_REQUIRED", 403, "Chỉ được thêm bạn bè vào nhóm.")

            if new_ids:
                await store.add_group_members(db, conversation_id, new_ids)

            row = await store.get_conversation(db, conversation_id, caller.id)
            return conversation_to_json(row)
