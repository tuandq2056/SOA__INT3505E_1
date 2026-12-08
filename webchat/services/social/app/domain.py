import base64
import hashlib
import json
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict


class SocialError(Exception):
    def __init__(self, code, status, message, related_id=None, fields=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.message = message
        self.related_id = related_id
        self.fields = fields

    def body(self):
        error = {
            "code": self.code,
            "message": self.message,
        }
        if self.fields is not None:
            error["fields"] = self.fields
        if self.related_id is not None:
            error["related_id"] = str(self.related_id)
        return error


def unauthenticated():
    return SocialError("UNAUTHENTICATED", 401, "Cần đăng nhập.")


def unavailable():
    return SocialError("SOCIAL_UNAVAILABLE", 503, "Social tạm thời không phản hồi, vui lòng thử lại sau.")


def conversation_not_found():
    return SocialError("CONVERSATION_NOT_FOUND", 404, "Không tìm thấy hội thoại.")


def invalid_cursor():
    return SocialError("INVALID_CURSOR", 422, "Con trỏ phân trang không hợp lệ.")


@dataclass
class User:
    id: UUID
    username: str

    def public(self):
        return {"id": str(self.id), "username": self.username}


class FriendRequestCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recipient_id: UUID


class FriendRequestDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["accepted", "declined", "cancelled"]


class GroupCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Độ dài tên và số thành viên kiểm tra ở routes.py.
    name: str
    member_ids: list[UUID]


class GroupMembersAdd(BaseModel):
    model_config = ConfigDict(extra="forbid")
    member_ids: list[UUID]


def sort_pair(user_a, user_b):
    if user_a < user_b:
        return user_a, user_b
    else:
        return user_b, user_a


def group_request_hash(name, member_ids):
    member_texts = []
    for member_id in member_ids:
        member_texts.append(str(member_id))
    # Sắp xếp để đảo thứ tự thành viên vẫn ra cùng một hash.
    member_texts.sort()

    text = json.dumps([name, member_texts])
    data = text.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def encode_cursor(values):
    text_values = []
    for value in values:
        text_values.append(str(value))

    text = json.dumps(text_values)
    encoded = base64.urlsafe_b64encode(text.encode("utf-8"))
    return encoded.decode("ascii")


def decode_cursor(cursor, size):
    try:
        decoded = base64.urlsafe_b64decode(cursor.encode("ascii"))
        text = decoded.decode("utf-8")
        values = json.loads(text)
    except ValueError:
        raise invalid_cursor()

    if not isinstance(values, list) or len(values) != size:
        raise invalid_cursor()
    for value in values:
        if not isinstance(value, str):
            raise invalid_cursor()
    return values
