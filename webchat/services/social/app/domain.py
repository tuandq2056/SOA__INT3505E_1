import base64
import json
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class SocialError(Exception):
    """Lỗi trả cho client; main.py đổi nó thành JSON ErrorResponse đúng hợp đồng.

    Ví dụ: raise SocialError("SELF_INVITE", 422, "Không thể tự kết bạn với chính mình.")
    """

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


def todo(issue):
    # Dùng tạm cho endpoint chưa làm; làm xong hết thì xóa.
    return SocialError("NOT_IMPLEMENTED", 501, "Chưa làm (" + issue + ").")


@dataclass
class User:
    id: UUID
    username: str

    def public(self):
        return {"id": str(self.id), "username": self.username}


# FastAPI kiểm tra body theo các class này; sai kiểu hoặc thừa trường thì tự trả 422.

class FriendRequestCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recipient_id: UUID


class FriendRequestDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["accepted", "declined", "cancelled"]


class GroupCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    member_ids: list[UUID] = Field(min_length=2, max_length=49)


def sort_pair(user_a, user_b):
    """Xếp id nhỏ trước để A-B và B-A thành cùng một cặp (bảng friendships, chat riêng)."""
    if user_a < user_b:
        return user_a, user_b
    else:
        return user_b, user_a


# next_cursor chứa vị trí dòng cuối của trang trước, ví dụ [created_at, id],
# đổi sang JSON rồi mã hóa base64. Client chỉ việc gửi lại nguyên chuỗi.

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
        raise SocialError("INVALID_CURSOR", 422, "Con trỏ phân trang không hợp lệ.")

    if not isinstance(values, list) or len(values) != size:
        raise SocialError("INVALID_CURSOR", 422, "Con trỏ phân trang không hợp lệ.")
    return values
