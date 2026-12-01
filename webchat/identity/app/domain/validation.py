import re

from app.domain.models import DomainError, ErrorFieldDetail

_USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,32}$")


def normalize_username(username: str) -> str:
    """Validate registration username and normalize to lowercase."""
    if not _USERNAME_RE.match(username):
        raise DomainError(
            code="VALIDATION_ERROR",
            message="Dữ liệu không hợp lệ.",
            status_code=422,
            fields=[ErrorFieldDetail(field="username", reason="invalid_format")],
        )
    return username.lower()


def validate_password(password: str) -> str:
    """Validate password length in Unicode code points while preserving whitespace."""
    length = len(password)
    if length < 8 or length > 128:
        raise DomainError(
            code="VALIDATION_ERROR",
            message="Dữ liệu không hợp lệ.",
            status_code=422,
            fields=[ErrorFieldDetail(field="password", reason="invalid_length")],
        )
    return password
