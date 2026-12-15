import ast
from pathlib import Path

import pytest

from app.domain.models import DomainError
from app.domain.security import hash_password, issue_access_token, verify_jwt, verify_password
from app.domain.validation import normalize_username, validate_password


def test_domain_has_no_framework_imports() -> None:
    forbidden = {"fastapi", "pydantic", "sqlalchemy", "alembic", "starlette", "httpx"}
    domain_dir = Path(__file__).resolve().parents[1] / "app" / "domain"
    for py_file in domain_dir.glob("*.py"):
        tree = ast.parse(py_file.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert alias.name.split(".")[0] not in forbidden
            elif isinstance(node, ast.ImportFrom) and node.module:
                assert node.module.split(".")[0] not in forbidden


def test_normalize_username_lowercases_valid_ascii() -> None:
    assert normalize_username("Long_01") == "long_01"


@pytest.mark.parametrize("bad_username", ["ab", "a" * 33, "user-name", "tuấn", "user name"])
def test_normalize_username_rejects_invalid(bad_username: str) -> None:
    with pytest.raises(DomainError) as exc:
        normalize_username(bad_username)
    assert exc.value.code == "VALIDATION_ERROR"
    assert exc.value.status_code == 422


def test_validate_password_accepts_strong_policy() -> None:
    pwd = "Strong_Pass1!"
    assert validate_password(pwd) == pwd
    assert validate_password("Aa1!😀aaa") == "Aa1!😀aaa"


@pytest.mark.parametrize(
    "bad_password",
    [
        "Ab1!abc",  # too short (7)
        "Aa1!" + ("x" * 125),  # too long (129)
        "Abcd 123!",  # contains ASCII space
        "Abcd\t123!",  # contains tab
        "Abcd\n123!",  # contains newline
        "Abcd\x00123!",  # contains NUL
        "Abcd\u00a0123!",  # contains NBSP
        "abcd1234!",  # missing uppercase
        "ABCD1234!",  # missing lowercase
        "Abcdefgh!",  # missing digit
        "Abcd1234",  # missing special character
    ],
)
def test_validate_password_rejects_invalid_policy(bad_password: str) -> None:
    with pytest.raises(DomainError) as exc:
        validate_password(bad_password)
    assert exc.value.code == "VALIDATION_ERROR"
    assert exc.value.status_code == 422
    assert exc.value.fields[0].field == "password"


def test_password_hash_and_verify() -> None:
    stored = hash_password("example123")
    assert verify_password("example123", stored) is True
    assert verify_password("wrong123", stored) is False


def test_jwt_audience_and_expiry() -> None:
    token = issue_access_token(
        user_id="u-1",
        username="long",
        secret="secret",
        now=1_000_000,
    )
    payload = verify_jwt(
        token,
        secret="secret",
        expected_audience="webchat",
        expected_issuer="webchat-identity",
        now=1_000_100,
    )
    assert payload["sub"] == "u-1"

    with pytest.raises(DomainError) as expired:
        verify_jwt(token, secret="secret", expected_audience="webchat", now=1_003_600)
    assert expired.value.code == "UNAUTHENTICATED"

    with pytest.raises(DomainError) as wrong_aud:
        verify_jwt(
            token,
            secret="secret",
            expected_audience="identity-internal",
            now=1_000_100,
            wrong_audience_status=403,
            wrong_audience_code="SERVICE_FORBIDDEN",
        )
    assert wrong_aud.value.status_code == 403
    assert wrong_aud.value.code == "SERVICE_FORBIDDEN"


def test_validate_display_name_trims_and_rejects_invalid() -> None:
    from app.domain.validation import validate_display_name

    assert validate_display_name("  Hoàng Long  ") == "Hoàng Long"
    for invalid in ["", "   ", "x" * 65, "bad\x00name"]:
        with pytest.raises(DomainError) as exc:
            validate_display_name(invalid)
        assert exc.value.code == "VALIDATION_ERROR"
        assert exc.value.status_code == 422
