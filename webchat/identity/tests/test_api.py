"""
API integration tests for the Identity service.
Uses in-process ASGI transport with SQLite — no server process needed.

NOTE: pytest-asyncio + asyncio event loop on Python 3.14/Windows sometimes
deadlocks inside the lifespan context manager when aiosqlite opens the first
connection. We work around this by using TestClient from starlette (sync ASGI)
for the healthz test, and by creating tables directly in the async fixture for
the full async tests.
"""

import uuid
from pathlib import Path

import pytest_asyncio
from sqlalchemy.ext.asyncio import create_async_engine

from app.config import Settings
from app.db import Base
from app.domain.security import sign_jwt
from app.main import create_app
from app.models import UserModel  # noqa: F401

# ---------------------------------------------------------------------------
# Shared helper: build a fully-initialised in-memory/file app
# ---------------------------------------------------------------------------


def _make_settings(tmp_path: Path) -> Settings:
    db_file = tmp_path / "test_identity.db"
    return Settings(
        database_url=f"sqlite+aiosqlite:///{db_file.as_posix()}",
        jwt_secret="test-browser-secret",
        service_jwt_secret="test-service-secret",
        auto_create_tables=False,  # we create tables ourselves below
    )


@pytest_asyncio.fixture(loop_scope="function")
async def client(tmp_path: Path):
    from httpx import ASGITransport, AsyncClient

    settings = _make_settings(tmp_path)

    # Create tables without going through lifespan (avoids deadlock)
    engine = create_async_engine(settings.database_url, future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await engine.dispose()

    # Build app with auto_create_tables=False so lifespan only sets up the pool
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
        ) as ac:
            yield ac


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


async def test_healthz(client) -> None:
    res = await client.get("/healthz")
    assert res.status_code == 200
    assert res.json() == {"status": "ok", "service": "identity"}


async def test_register_login_me_and_lookup_flow(client) -> None:
    reg = await client.post(
        "/api/v1/auth/register",
        json={"username": "Long_01", "password": "example123"},
    )
    assert reg.status_code == 201
    user_data = reg.json()
    assert user_data["username"] == "long_01"
    uuid.UUID(user_data["id"])

    # Case-insensitive collision
    dup = await client.post(
        "/api/v1/auth/register",
        json={"username": "long_01", "password": "example123"},
    )
    assert dup.status_code == 409
    assert dup.json()["error"]["code"] == "USERNAME_TAKEN"
    assert dup.json()["request_id"]

    # Login
    login_res = await client.post(
        "/api/v1/auth/login",
        json={"username": "long_01", "password": "example123"},
    )
    assert login_res.status_code == 200
    token_data = login_res.json()
    assert token_data["token_type"] == "Bearer"
    assert token_data["expires_in"] == 3600
    assert token_data["user"] == user_data

    headers = {"Authorization": f"Bearer {token_data['access_token']}"}

    me_res = await client.get("/api/v1/users/me", headers=headers)
    assert me_res.status_code == 200
    assert me_res.json() == user_data

    lookup = await client.get("/api/v1/users/by-username/Long_01", headers=headers)
    assert lookup.status_code == 200
    assert lookup.json() == user_data

    missing = await client.get("/api/v1/users/by-username/nobody_here", headers=headers)
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "USER_NOT_FOUND"


async def test_login_bad_credentials_vs_validation(client) -> None:
    res = await client.post(
        "/api/v1/auth/login",
        json={"username": "a", "password": "x"},
    )
    assert res.status_code == 401
    assert res.json()["error"]["code"] == "INVALID_CREDENTIALS"

    missing_field = await client.post(
        "/api/v1/auth/login",
        json={"username": "long"},
    )
    assert missing_field.status_code == 422
    assert missing_field.json()["error"]["code"] == "VALIDATION_ERROR"


async def test_google_endpoints_return_501_when_disabled(client) -> None:
    start_res = await client.get("/api/v1/auth/google/start")
    assert start_res.status_code == 501
    assert start_res.json()["error"]["code"] == "GOOGLE_DISABLED"

    exchange_res = await client.post("/api/v1/auth/google/exchange")
    assert exchange_res.status_code == 501
    assert exchange_res.json()["error"]["code"] == "GOOGLE_DISABLED"


async def test_internal_get_user_enforces_service_token_audience(client) -> None:
    reg = await client.post(
        "/api/v1/auth/register",
        json={"username": "lam", "password": "example456"},
    )
    user_id = reg.json()["id"]

    login_res = await client.post(
        "/api/v1/auth/login",
        json={"username": "lam", "password": "example456"},
    )
    browser_token = login_res.json()["access_token"]

    # Browser token on /internal → 401
    res_browser = await client.get(
        f"/internal/v1/users/{user_id}",
        headers={"Authorization": f"Bearer {browser_token}"},
    )
    assert res_browser.status_code == 401
    assert res_browser.json()["error"]["code"] == "UNAUTHENTICATED"

    # Wrong-audience service token → 403
    wrong_svc_token = sign_jwt(
        {"sub": "social", "aud": "chat-internal", "exp": 9_999_999_999},
        "test-service-secret",
    )
    res_forbidden = await client.get(
        f"/internal/v1/users/{user_id}",
        headers={"Authorization": f"Bearer {wrong_svc_token}"},
    )
    assert res_forbidden.status_code == 403
    assert res_forbidden.json()["error"]["code"] == "SERVICE_FORBIDDEN"

    # Valid service token → 200
    valid_svc_token = sign_jwt(
        {"sub": "social", "aud": "identity-internal", "exp": 9_999_999_999},
        "test-service-secret",
    )
    res_ok = await client.get(
        f"/internal/v1/users/{user_id}",
        headers={"Authorization": f"Bearer {valid_svc_token}"},
    )
    assert res_ok.status_code == 200
    assert res_ok.json() == {"id": user_id, "username": "lam"}


async def test_request_id_propagation_normalization_and_logging(client, caplog):
    caplog.set_level("INFO", logger="identity.http")

    custom_rid = "55000000-0000-4000-8000-000000000099"
    res_err = await client.get(
        "/api/v1/users/me",
        headers={"X-Request-ID": custom_rid},
    )
    assert res_err.status_code == 401
    assert res_err.headers["X-Request-ID"] == custom_rid
    assert res_err.json()["request_id"] == custom_rid
    assert custom_rid in caplog.text

    # 32-hex Nginx $request_id should normalize cleanly to canonical hyphenated UUID
    hex32 = "550000000000400080000000000000aa"
    expected_uuid = str(uuid.UUID(hex32))
    res_hex = await client.get(
        "/api/v1/users/me",
        headers={"X-Request-ID": hex32},
    )
    assert res_hex.headers["X-Request-ID"] == expected_uuid
    assert res_hex.json()["request_id"] == expected_uuid

    # Invalid X-Request-ID falls back to generated valid UUIDv4
    res_invalid = await client.get(
        "/api/v1/users/me",
        headers={"X-Request-ID": "not-a-uuid"},
    )
    generated = res_invalid.headers["X-Request-ID"]
    assert uuid.UUID(generated).version == 4
    assert res_invalid.json()["request_id"] == generated


async def test_refresh_token_rotation_reuse_detection_and_logout_revoke(client, tmp_path: Path):
    from sqlalchemy import select

    from app.models import RefreshTokenModel

    await client.post(
        "/api/v1/auth/register",
        json={"username": "refresh_user", "password": "password123"},
    )

    login1 = await client.post(
        "/api/v1/auth/login",
        json={"username": "refresh_user", "password": "password123"},
    )
    assert login1.status_code == 200
    body1 = login1.json()
    rt1 = body1["refresh_token"]
    assert isinstance(rt1, str) and len(rt1) >= 32
    assert body1["refresh_expires_in"] == 604800

    # Verify DB stores SHA-256/HMAC hash rather than plaintext refresh token
    db_file = tmp_path / "test_identity.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file.as_posix()}", future=True)
    async with engine.connect() as conn:
        rows = (await conn.execute(select(RefreshTokenModel))).all()
    await engine.dispose()
    assert len(rows) == 1
    assert rows[0].token_hash != rt1
    assert len(rows[0].token_hash) == 64

    # Rotate rt1 -> rt2
    ref1 = await client.post("/api/v1/auth/refresh", json={"refresh_token": rt1})
    assert ref1.status_code == 200
    rt2 = ref1.json()["refresh_token"]
    assert rt2 != rt1

    # Reusing already rotated rt1 triggers family revocation -> both rt1 and rt2 fail
    reuse = await client.post("/api/v1/auth/refresh", json={"refresh_token": rt1})
    assert reuse.status_code == 401
    assert reuse.json()["error"]["code"] == "UNAUTHENTICATED"

    rt2_after_reuse = await client.post("/api/v1/auth/refresh", json={"refresh_token": rt2})
    assert rt2_after_reuse.status_code == 401

    # Two concurrent sessions: logout revokes one family, revoke_all revokes remaining sessions
    creds = {"username": "refresh_user", "password": "password123"}
    s_a = (await client.post("/api/v1/auth/login", json=creds)).json()
    s_b = (await client.post("/api/v1/auth/login", json=creds)).json()

    logout_res = await client.post(
        "/api/v1/auth/logout",
        json={"refresh_token": s_a["refresh_token"]},
    )
    assert logout_res.status_code == 204
    # Idempotent logout
    logout_again = await client.post(
        "/api/v1/auth/logout",
        json={"refresh_token": s_a["refresh_token"]},
    )
    assert logout_again.status_code == 204
    ref_after_logout = await client.post(
        "/api/v1/auth/refresh",
        json={"refresh_token": s_a["refresh_token"]},
    )
    assert ref_after_logout.status_code == 401

    # Session B is still valid until revoke_all is called
    revoke_res = await client.post(
        "/api/v1/auth/revoke",
        headers={"Authorization": f"Bearer {s_b['access_token']}"},
        json={"revoke_all": True},
    )
    assert revoke_res.status_code == 200
    assert revoke_res.json()["revoked"] >= 1
    ref_after_revoke = await client.post(
        "/api/v1/auth/refresh",
        json={"refresh_token": s_b["refresh_token"]},
    )
    assert ref_after_revoke.status_code == 401


