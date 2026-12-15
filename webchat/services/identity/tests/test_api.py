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
from secrets import token_hex

import pytest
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


_SERVICE_KEY = token_hex(32)


def _make_settings(tmp_path: Path) -> Settings:
    db_file = tmp_path / "test_identity.db"
    return Settings(
        database_url=f"sqlite+aiosqlite:///{db_file.as_posix()}",
        jwt_secret=token_hex(32),
        service_jwt_secret=_SERVICE_KEY,
        refresh_token_pepper=token_hex(32),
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
        json={"username": "Long_01", "password": "Example123!"},
    )
    assert reg.status_code == 201
    user_data = reg.json()
    assert user_data["username"] == "long_01"
    uuid.UUID(user_data["id"])

    # Case-insensitive collision
    dup = await client.post(
        "/api/v1/auth/register",
        json={"username": "long_01", "password": "Example123!"},
    )
    assert dup.status_code == 409
    assert dup.json()["error"]["code"] == "USERNAME_TAKEN"
    assert dup.json()["request_id"]

    # Login
    login_res = await client.post(
        "/api/v1/auth/login",
        json={"username": "long_01", "password": "Example123!"},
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
        json={"username": "lam", "password": "Example456!"},
    )
    user_id = reg.json()["id"]

    login_res = await client.post(
        "/api/v1/auth/login",
        json={"username": "lam", "password": "Example456!"},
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
        _SERVICE_KEY,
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
        _SERVICE_KEY,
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
        json={"username": "refresh_user", "password": "Password123!"},
    )

    login1 = await client.post(
        "/api/v1/auth/login",
        json={"username": "refresh_user", "password": "Password123!"},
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
    creds = {"username": "refresh_user", "password": "Password123!"}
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


async def test_google_oauth_protocol_flow_pkce_cookie_and_single_use_state(tmp_path: Path):
    import base64
    import hashlib
    from urllib.parse import parse_qs, urlparse

    import httpx
    from httpx import ASGITransport, AsyncClient

    from app.adapters.outbound.google_oauth_adapter import HttpGoogleOAuthClient

    db_file = tmp_path / "google_oauth.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_file.as_posix()}",
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
        google_oauth_enabled=True,
        google_client_id="test-google-client-id",
        google_client_secret="test-google-client-secret",
        google_redirect_uri="https://webchat.example.com/api/v1/auth/google/callback",
        google_cookie_secure=True,
        auto_create_tables=False,
    )
    engine = create_async_engine(settings.database_url, future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await engine.dispose()

    captured_verifiers: list[str] = []
    next_mode = {"status": "ok"}

    def mock_google_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://oauth2.googleapis.com/token":
            if next_mode["status"] == "unavailable":
                return httpx.Response(503, json={"error": "temporarily_unavailable"})
            if next_mode["status"] == "bad_code":
                return httpx.Response(400, json={"error": "invalid_grant"})
            body_text = request.content.decode("utf-8")
            form = parse_qs(body_text)
            captured_verifiers.append(form["code_verifier"][0])
            return httpx.Response(
                200,
                json={"access_token": "goog-access-tok", "token_type": "Bearer"},
            )
        if str(request.url) == "https://openidconnect.googleapis.com/v1/userinfo":
            return httpx.Response(
                200,
                json={
                    "sub": "google-sub-999",
                    "email": "Tuan.Dev@gmail.com",
                    "email_verified": True,
                },
            )
        return httpx.Response(404)

    app = create_app(settings)
    app.state.google_oauth_client = HttpGoogleOAuthClient(
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        redirect_uri=settings.google_redirect_uri,
        transport=httpx.MockTransport(mock_google_handler),
    )

    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="https://webchat.example.com",
            follow_redirects=False,
        ) as ac:
            # 1. Start returns 302 with PKCE S256 & HttpOnly Secure SameSite=Lax cookie
            start1 = await ac.get("/api/v1/auth/google/start")
            assert start1.status_code == 302
            loc = urlparse(start1.headers["location"])
            assert loc.scheme == "https" and loc.netloc == "accounts.google.com"
            qs = parse_qs(loc.query)
            assert qs["client_id"] == ["test-google-client-id"]
            assert qs["response_type"] == ["code"]
            assert qs["code_challenge_method"] == ["S256"]
            assert qs["state"][0]
            challenge1 = qs["code_challenge"][0]

            set_cookie = start1.headers["set-cookie"]
            assert "wc_google_flow=" in set_cookie
            assert "HttpOnly" in set_cookie
            assert "Secure" in set_cookie
            assert "SameSite=lax" in set_cookie or "SameSite=Lax" in set_cookie
            assert "Path=/api/v1/auth/google" in set_cookie

            # Mismatched state -> 400 OAUTH_STATE_INVALID
            bad_state = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "auth-code-1", "state": "wrong-state"},
            )
            assert bad_state.status_code == 400
            assert bad_state.json()["error"]["code"] == "OAUTH_STATE_INVALID"

            # Re-start fresh flow for valid exchange
            start2 = await ac.get("/api/v1/auth/google/start")
            qs2 = parse_qs(urlparse(start2.headers["location"]).query)
            state2 = qs2["state"][0]
            challenge2 = qs2["code_challenge"][0]

            ex_ok = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "auth-code-2", "state": state2},
            )
            assert ex_ok.status_code == 200
            tok = ex_ok.json()
            assert tok["token_type"] == "Bearer"
            assert tok["access_token"] and tok["refresh_token"]
            assert tok["user"]["username"].startswith("tuan_dev_")
            # Verify PKCE S256 verifier sent to Google matches challenge2 from /start!
            digest = hashlib.sha256(captured_verifiers[-1].encode("ascii")).digest()
            expected_challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
            assert expected_challenge == challenge2

            # Cookie was cleared on exchange
            cleared_cookie = ex_ok.headers["set-cookie"]
            assert "Max-Age=0" in cleared_cookie or 'wc_google_flow=""' in cleared_cookie

            # Reusing state2 even with a saved cookie must fail (single-use state in DB!)
            ac.cookies.set(
                "wc_google_flow",
                start2.cookies["wc_google_flow"],
                domain="webchat.example.com",
                path="/api/v1/auth/google",
            )
            replay = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "auth-code-2", "state": state2},
            )
            assert replay.status_code == 400
            assert replay.json()["error"]["code"] == "OAUTH_STATE_INVALID"

            # Logging in a second time with same Google sub maps to the EXACT same user_id
            start3 = await ac.get("/api/v1/auth/google/start")
            state3 = parse_qs(urlparse(start3.headers["location"]).query)["state"][0]
            ex_again = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "auth-code-3", "state": state3},
            )
            assert ex_again.status_code == 200
            assert ex_again.json()["user"]["id"] == tok["user"]["id"]

            # Bad code from Google -> 401 GOOGLE_CODE_INVALID
            start4 = await ac.get("/api/v1/auth/google/start")
            state4 = parse_qs(urlparse(start4.headers["location"]).query)["state"][0]
            next_mode["status"] = "bad_code"
            bad_code = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "expired-code", "state": state4},
            )
            assert bad_code.status_code == 401
            assert bad_code.json()["error"]["code"] == "GOOGLE_CODE_INVALID"

            # Google 5xx outage -> 503 GOOGLE_UNAVAILABLE
            start5 = await ac.get("/api/v1/auth/google/start")
            state5 = parse_qs(urlparse(start5.headers["location"]).query)["state"][0]
            next_mode["status"] = "unavailable"
            outage = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "code-5", "state": state5},
            )
            assert outage.status_code == 503
            assert outage.json()["error"]["code"] == "GOOGLE_UNAVAILABLE"

            assert challenge1 != challenge2


async def test_http_errors_and_db_outage_conform_to_error_response_contract(client):
    rid_404 = "55000000-0000-4000-8000-000000000404"
    res_404 = await client.get("/api/v1/auth/nonexistent", headers={"X-Request-ID": rid_404})
    assert res_404.status_code == 404
    assert res_404.headers["X-Request-ID"] == rid_404
    assert res_404.json()["request_id"] == rid_404
    assert res_404.json()["error"]["code"] == "NOT_FOUND"

    rid_405 = "55000000-0000-4000-8000-000000000405"
    res_405 = await client.get("/api/v1/auth/login", headers={"X-Request-ID": rid_405})
    assert res_405.status_code == 405
    assert res_405.headers["X-Request-ID"] == rid_405
    assert res_405.json()["request_id"] == rid_405
    assert res_405.json()["error"]["code"] == "VALIDATION_ERROR"
    assert res_405.headers["Allow"] == "POST"

    profile = await client.options("/api/v2/users/me")
    assert profile.status_code == 405
    assert profile.headers["Allow"] == "GET, PATCH"


async def test_database_error_returns_503_identity_unavailable(tmp_path: Path):
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy.exc import OperationalError

    from app.deps import get_user_repository

    settings = _make_settings(tmp_path)
    app = create_app(settings)

    class BrokenRepo:
        async def get_by_username(self, username: str):
            raise OperationalError("SELECT 1", {}, Exception("db down"))

    app.dependency_overrides[get_user_repository] = lambda: BrokenRepo()

    async with app.router.lifespan_context(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            res = await ac.post(
                "/api/v1/auth/login",
                json={"username": "someone", "password": "Password123!"},
            )
    assert res.status_code == 503
    body = res.json()
    assert body["error"]["code"] == "IDENTITY_UNAVAILABLE"
    uuid.UUID(body["request_id"])


async def test_v1_deprecation_headers_v2_profile_and_operability_endpoints(
    client,
    tmp_path: Path,
):
    # Register + login local user
    reg = await client.post(
        "/api/v1/auth/register",
        json={"username": "lifecycle_user", "password": "Password123!"},
    )
    assert reg.status_code == 201
    login = await client.post(
        "/api/v1/auth/login",
        json={"username": "lifecycle_user", "password": "Password123!"},
    )
    tok = login.json()["access_token"]

    # v1 remains 100% backward compatible while emitting RFC 8594 Deprecation headers
    me_v1 = await client.get("/api/v1/users/me", headers={"Authorization": f"Bearer {tok}"})
    assert me_v1.status_code == 200
    assert set(me_v1.json().keys()) == {"id", "username"}
    assert me_v1.headers.get("deprecation") == "true"
    assert "sunset" in me_v1.headers
    assert '</api/v2/users/me>; rel="successor-version"' in me_v1.headers.get("link", "")

    # v2 exposes auth_provider + created_at (RFC 3339 UTC)
    me_v2 = await client.get("/api/v2/users/me", headers={"Authorization": f"Bearer {tok}"})
    assert me_v2.status_code == 200
    v2_body = me_v2.json()
    assert v2_body["id"] == reg.json()["id"]
    assert v2_body["username"] == "lifecycle_user"
    assert v2_body["auth_provider"] == "local"
    assert v2_body["created_at"].endswith("Z")

    # /healthz/ready and /metrics operability endpoints
    ready = await client.get("/healthz/ready")
    assert ready.status_code == 200
    assert ready.json() == {
        "status": "ok",
        "service": "identity",
        "database": "up",
        "redis": "disabled",
    }

    metrics_res = await client.get("/metrics")
    assert metrics_res.status_code == 200
    assert "identity_users_total 1" in metrics_res.text
    assert "identity_outbox_pending " in metrics_res.text
    assert "identity_uptime_seconds " in metrics_res.text


async def test_register_display_name_patch_v2_and_google_display_name(
    client,
) -> None:
    reg1 = await client.post(
        "/api/v1/auth/register",
        json={
            "username": "alpha_user",
            "password": "Password123!",
            "display_name": "  Nguyễn Tuấn  ",
        },
    )
    assert reg1.status_code == 201
    assert set(reg1.json().keys()) == {"id", "username"}

    reg2 = await client.post(
        "/api/v1/auth/register",
        json={"username": "beta_user", "password": "Password123!"},
    )
    assert reg2.status_code == 201

    bad_reg = await client.post(
        "/api/v1/auth/register",
        json={"username": "gamma_user", "password": "Password123!", "display_name": "   "},
    )
    assert bad_reg.status_code == 422

    tok1 = (
        await client.post(
            "/api/v1/auth/login",
            json={"username": "alpha_user", "password": "Password123!"},
        )
    ).json()["access_token"]
    tok2 = (
        await client.post(
            "/api/v1/auth/login",
            json={"username": "beta_user", "password": "Password123!"},
        )
    ).json()["access_token"]

    me1 = await client.get("/api/v2/users/me", headers={"Authorization": f"Bearer {tok1}"})
    assert me1.status_code == 200
    assert me1.json()["display_name"] == "Nguyễn Tuấn"
    assert me1.json()["id"] != reg2.json()["id"]

    me2 = await client.get("/api/v2/users/me", headers={"Authorization": f"Bearer {tok2}"})
    assert me2.status_code == 200
    assert me2.json()["display_name"] == "beta_user"

    # Two distinct users can share the same display_name while keeping unique ids & usernames.
    patched = await client.patch(
        "/api/v2/users/me",
        headers={"Authorization": f"Bearer {tok2}"},
        json={"display_name": "Nguyễn Tuấn"},
    )
    assert patched.status_code == 200
    assert patched.json()["display_name"] == "Nguyễn Tuấn"
    assert patched.json()["username"] == "beta_user"
    assert patched.json()["id"] == reg2.json()["id"]

    for invalid_name in ("x" * 65, "   ", "bad\x00name"):
        invalid_patch = await client.patch(
            "/api/v2/users/me",
            headers={"Authorization": f"Bearer {tok2}"},
            json={"display_name": invalid_name},
        )
        assert invalid_patch.status_code == 422
        assert invalid_patch.json()["error"]["code"] == "VALIDATION_ERROR"

    unauth_patch = await client.patch("/api/v2/users/me", json={"display_name": "Hacker"})
    assert unauth_patch.status_code == 401


async def test_google_oauth_preserves_duplicate_display_name_with_unique_tag(
    tmp_path: Path,
) -> None:
    from sqlalchemy import event
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.adapters.outbound.postgres_repository import (
        PostgresOAuthFlowRepository,
        PostgresOAuthIdentityRepository,
        PostgresRefreshTokenRepository,
    )
    from app.adapters.outbound.security_adapter import JwtTokenAdapter
    from app.application.use_cases import GoogleOAuthUseCase
    from app.config import Settings
    from app.db import Base
    from app.domain.models import GoogleUserInfo

    db_path = tmp_path / "oauth_display.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}", future=True)

    @event.listens_for(engine.sync_engine, "connect")
    def _enable_sqlite_fk(dbapi_conn, _record) -> None:
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA foreign_keys=ON")
        cur.close()
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path.as_posix()}",
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
        google_oauth_enabled=True,
        google_client_id="cid",
        google_client_secret="csec",
        google_redirect_uri="http://localhost/cb",
    )

    class StubGoogleClient:
        def __init__(self, sub: str) -> None:
            self._sub = sub

        def build_authorize_url(self, *, state: str, nonce: str, code_challenge: str) -> str:
            return f"https://accounts.google.com?state={state}"

        async def exchange_code(
            self, *, code: str, code_verifier: str, expected_nonce: str | None = None
        ) -> GoogleUserInfo:
            return GoogleUserInfo(
                sub=self._sub,
                email="tuan@example.com",
                email_verified=True,
                name="Nguyễn Tuấn",
            )

    from urllib.parse import parse_qs, urlparse

    async with session_factory() as db:
        sessions = []
        for sub in ("google-sub-1", "google-sub-2"):
            uc = GoogleOAuthUseCase(
                enabled=True,
                cookie_secret=settings.jwt_secret,
                flow_repo=PostgresOAuthFlowRepository(db),
                oauth_identity_repo=PostgresOAuthIdentityRepository(db),
                google_client=StubGoogleClient(sub),
                tokens=JwtTokenAdapter(settings),
                refresh_repo=PostgresRefreshTokenRepository(db),
            )
            authorize_url, flow_cookie = await uc.start_flow()
            state = parse_qs(urlparse(authorize_url).query)["state"][0]
            sessions.append(
                await uc.exchange_code(
                    code="code-ok",
                    state=state,
                    cookie_value=flow_cookie,
                )
            )
    assert sessions[0].user.id != sessions[1].user.id
    assert sessions[0].user.username != sessions[1].user.username
    assert sessions[0].user.display_name == "Nguyễn Tuấn"
    assert sessions[1].user.display_name == "Nguyễn Tuấn"
    await engine.dispose()


def test_get_settings_google_defaults_dev_and_prod(monkeypatch) -> None:
    from app.config import get_settings

    for key in ("IDENTITY_ENV", "ENV", "GOOGLE_REDIRECT_URI", "GOOGLE_COOKIE_SECURE"):
        monkeypatch.delenv(key, raising=False)

    for key in ("JWT_SECRET", "SERVICE_JWT_SECRET", "REFRESH_TOKEN_PEPPER"):
        monkeypatch.setenv(key, token_hex(32))
    monkeypatch.setenv("IDENTITY_ENV", "development")
    dev_settings = get_settings()
    assert dev_settings.google_redirect_uri == "http://127.0.0.1:5173/auth/google/callback"
    assert dev_settings.google_cookie_secure is False

    monkeypatch.setenv("IDENTITY_ENV", "production")
    prod_settings = get_settings()
    assert prod_settings.google_cookie_secure is True

    monkeypatch.setenv("GOOGLE_COOKIE_SECURE", "false")
    assert get_settings().google_cookie_secure is False


@pytest.mark.parametrize(
    "bad_password",
    [
        "Strong 1!",  # space not allowed
        "strong123!",  # missing uppercase
        "STRONG123!",  # missing lowercase
        "StrongPass!",  # missing digit
        "Strong1234",  # missing special character
    ],
)
async def test_register_rejects_weak_or_whitespace_password(client, bad_password: str) -> None:
    res = await client.post(
        "/api/v1/auth/register",
        json={"username": "pw_policy_user", "password": bad_password},
    )
    assert res.status_code == 422
    body = res.json()
    assert body["error"]["code"] == "VALIDATION_ERROR"
    assert any(f["field"] == "password" for f in body["error"]["fields"])
