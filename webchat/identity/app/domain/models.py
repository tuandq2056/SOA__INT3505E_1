from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class UserRecord:
    id: str
    username: str
    password_hash: str


@dataclass(frozen=True, slots=True)
class ErrorFieldDetail:
    field: str
    reason: str


class DomainError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        status_code: int,
        fields: list[ErrorFieldDetail] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.fields = fields
