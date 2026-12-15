from dataclasses import dataclass
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, field_validator


class ChatError(Exception):
    def __init__(self, code: str, status: int, message: str):
        super().__init__(message)
        self.code = code
        self.status = status

    def frame(self, request_id):
        return {"type": "error", "request_id": request_id, "code": self.code,
                "message": str(self), "retryable": self.status == 503}


@dataclass(frozen=True)
class User:
    id: UUID
    username: str
    expires: int


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Text(Model):
    type: Literal["text"]
    text: str = Field(min_length=1, max_length=4000)

    @field_validator("text")
    @classmethod
    def reject_blank_text(cls, text: str) -> str:
        if not text.strip():
            raise ValueError("Message text cannot be blank.")
        return text


class Media(Model):
    type: Literal["audio", "file"]
    attachment_id: UUID


class Authenticate(Model):
    type: Literal["session.authenticate"]
    request_id: UUID
    access_token: str


class RoomCommand(Model):
    type: Literal["conversation.subscribe", "conversation.unsubscribe"]
    request_id: UUID
    conversation_id: UUID


class Send(Model):
    type: Literal["message.send"]
    request_id: UUID
    conversation_id: UUID
    client_message_id: UUID
    content: Annotated[Text | Media, Field(discriminator="type")]


frames = TypeAdapter(Annotated[Authenticate | RoomCommand | Send, Field(discriminator="type")])


def unavailable():
    return ChatError("CHAT_UNAVAILABLE", 503, "Chat storage is unavailable.")
