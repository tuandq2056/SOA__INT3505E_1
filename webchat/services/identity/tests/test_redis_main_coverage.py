"""Unit and Hypothesis tests for Redis adapters, app lifespan, OAuth, and client errors."""

from __future__ import annotations

import asyncio
import base64
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
from hypothesis import given
from hypothesis import settings as h_settings
from hypothesis import strategies as st
from sqlalchemy.ext.asyncio import AsyncSession

from app.adapters.client import IdentityClientAdapter, IdentityClientError
from app.adapters.outbound.google_oauth_adapter import (
    HttpGoogleOAuthClient,
    _extract_unverified_id_token_claims,
)
from app.adapters.outbound.redis_adapter import (
    InMemoryLoginRateLimiter,
    InMemorySessionRevocationStore,
    NoopEventBroker,
    RedisEventBroker,
    RedisLoginRateLimiter,
    RedisSessionRevocationStore,
)
from app.application.use_cases import (
    GoogleOAuthUseCase,
    LogoutUseCase,
    RefreshSessionUseCase,
    RevokeTokensUseCase,
    _derive_google_username,
)
from app.config import Settings
from app.domain.models import DomainError, RefreshTokenRecord, UserRecord
from app.domain.security import (
    hash_password,
    issue_access_token,
    sign_jwt,
    verify_jwt,
    verify_password,
)
from app.domain.validation import normalize_username
from app.main import RequestIdMiddleware, create_app


class FakeAsyncRedis:
    """Minimal in-memory fake matching redis.asyncio methods used by Identity."""

    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.kv: dict[str, str] = {}
        self.ttls: dict[str, int] = {}
        self.published: list[tuple[str, str]] = []
        self.closed = False

    def _guard(self) -> None:
        if self.fail:
            raise ConnectionError("simulated redis outage")

    async def publish(self, channel: str, message: str) -> None:
        self._guard()
        self.published.append((channel, message))

    async def setex(self, key: str, ttl: int, value: str) -> None:
        self._guard()
        self.kv[key] = value
        self.ttls[key] = ttl

    async def exists(self, key: str) -> int:
        self._guard()
        return 1 if key in self.kv else 0

    async def get(self, key: str) -> str | None:
        self._guard()
        return self.kv.get(key)

    async def ttl(self, key: str) -> int:
        self._guard()
        return self.ttls.get(key, -2)

    async def incr(self, key: str) -> int:
        self._guard()
        val = int(self.kv.get(key, "0")) + 1
        self.kv[key] = str(val)
        return val

    async def expire(self, key: str, ttl: int) -> None:
        self._guard()
        self.ttls[key] = ttl

    async def delete(self, *keys: str) -> None:
        self._guard()
        for key in keys:
            self.kv.pop(key, None)
            self.ttls.pop(key, None)

    async def ping(self) -> bool:
        self._guard()
        return True

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_noop_and_redis_event_broker() -> None:
    noop = NoopEventBroker()
    await noop.publish("chan", "msg")
    await noop.close()

    fake = FakeAsyncRedis()
    with patch("redis.asyncio.from_url", return_value=fake):
        broker = RedisEventBroker("redis://127.0.0.1:6379/0")
    await broker.publish("webchat:identity:events", '{"type":"test"}')
    assert fake.published == [("webchat:identity:events", '{"type":"test"}')]
    await broker.close()
    assert fake.closed is True


@pytest.mark.asyncio
async def test_inmemory_and_redis_revocation_stores(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = [100.0]
    monkeypatch.setattr("app.adapters.outbound.redis_adapter.time.monotonic", lambda: clock[0])

    mem = InMemorySessionRevocationStore()
    await mem.revoke_jti("jti-1", ttl_seconds=5)
    await mem.revoke_user_before("user-1", cutoff_ms=5000, ttl_seconds=5)
    assert await mem.is_revoked(user_id="user-1", jti="jti-1", iat_ms=9999) is True
    assert await mem.is_revoked(user_id="user-1", jti="jti-2", iat_ms=4000) is True
    clock[0] = 200.0  # prune expired jti + user cutoff entries
    assert await mem.is_revoked(user_id="user-1", jti="jti-1", iat_ms=4000) is False

    fake = FakeAsyncRedis()
    with patch("redis.asyncio.from_url", return_value=fake):
        store = RedisSessionRevocationStore("redis://127.0.0.1:6379/0")

    await store.revoke_jti("jti-a", 30)
    await store.revoke_user_before("user-a", 1000, 30)
    assert fake.kv["identity:revoked_jti:jti-a"] == "1"
    assert fake.kv["identity:revoked_before_ms:user-a"] == "1000"
    assert await store.is_revoked(user_id="user-a", jti="jti-a", iat_ms=2000) is True

    # Hit Redis remote keys directly when local fallback has no entries
    store._fallback = InMemorySessionRevocationStore()
    assert await store.is_revoked(user_id="user-a", jti="jti-a", iat_ms=2000) is True
    assert await store.is_revoked(user_id="user-a", jti="fresh", iat_ms=900) is True
    assert await store.is_revoked(user_id="user-a", jti="fresh", iat_ms=None) is True
    assert await store.is_revoked(user_id="user-a", jti="fresh", iat_ms=2000) is False

    # Outage fallback logging path
    fake.fail = True
    await store.revoke_jti("jti-err", 10)
    await store.revoke_user_before("user-err", 500, 10)
    store._fallback = InMemorySessionRevocationStore()
    assert await store.is_revoked(user_id="user-err", jti="jti-err", iat_ms=1000) is False
    await store.close()
    assert fake.closed is True


@pytest.mark.asyncio
async def test_inmemory_and_redis_rate_limiter(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = [10.0]
    monkeypatch.setattr("app.adapters.outbound.redis_adapter.time.monotonic", lambda: clock[0])

    mem = InMemoryLoginRateLimiter()
    await mem.record_failure("alice", max_attempts=3, window_seconds=10)
    clock[0] = 25.0  # past window_reset -> pruned on check_allowed
    assert await mem.check_allowed("alice") is None

    fake = FakeAsyncRedis()
    with patch("redis.asyncio.from_url", return_value=fake):
        limiter = RedisLoginRateLimiter("redis://127.0.0.1:6379/0")

    assert await limiter.check_allowed("bob") is None
    await limiter.record_failure("bob", max_attempts=2, window_seconds=30)
    assert fake.ttls["identity:login_fail:bob"] == 30
    await limiter.record_failure("bob", max_attempts=2, window_seconds=30)
    assert await limiter.check_allowed("bob") is not None

    # Check Redis TTL block even if local fallback is empty
    limiter._fallback = InMemoryLoginRateLimiter()
    assert await limiter.check_allowed("bob") == 30

    await limiter.reset("bob")
    assert await limiter.check_allowed("bob") is None

    # Redis outage fallback path
    fake.fail = True
    await limiter.record_failure("carol", max_attempts=2, window_seconds=15)
    limiter._fallback = InMemoryLoginRateLimiter()
    assert await limiter.check_allowed("carol") is None
    await limiter.reset("carol")
    await limiter.close()
    assert fake.closed is True


@pytest.mark.asyncio
async def test_main_lifespan_redis_relay_and_error_handlers(tmp_path: Path) -> None:
    fake = FakeAsyncRedis()
    db_path = tmp_path / "lifespan_redis.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path.as_posix()}",
        jwt_secret="test-jwt-secret-must-be-32-chars!!",
        service_jwt_secret="test-svc-secret-must-be-32-chars!",
        refresh_token_pepper="test-pepper-32-chars-minimum-ok!",
        redis_url="redis://127.0.0.1:6379/0",
        outbox_poll_interval_seconds=0.05,
        auto_create_tables=True,
    )

    with patch("redis.asyncio.from_url", return_value=fake):
        app = create_app(settings)

        @app.get("/_test/crash")
        async def _crash() -> None:
            raise RuntimeError("boom")

        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                ready_up = await client.get("/healthz/ready")
                assert ready_up.status_code == 200
                assert ready_up.json()["redis"] == "up"

                reg = await client.post(
                    "/api/v1/auth/register",
                    json={"username": "relay_bob", "password": "Password123!"},
                )
                assert reg.status_code == 201
                await asyncio.sleep(0.15)
                assert len(fake.published) >= 1

                # Trigger redis down branch on /healthz/ready and relay resilience
                fake.fail = True
                ready_down = await client.get("/healthz/ready")
                assert ready_down.status_code == 200
                assert ready_down.json()["status"] == "degraded"
                assert ready_down.json()["redis"] == "down"
                await asyncio.sleep(0.1)

                # Trigger unhandled middleware exception log + 500 handler
                err_res = await client.get("/_test/crash")
                assert err_res.status_code == 500
                assert err_res.json()["error"]["code"] == "INTERNAL_ERROR"
                assert "X-Request-ID" in err_res.headers

        assert fake.closed is True


@pytest.mark.asyncio
async def test_request_id_middleware_reraises_unhandled_exception() -> None:
    async def failing_app(scope, receive, send):
        raise ValueError("middleware boom")

    mw = RequestIdMiddleware(failing_app)
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/boom",
        "headers": [],
    }
    request = httpx.Request("GET", "http://test/boom")
    assert request.url.path == "/boom"
    from starlette.requests import Request

    with pytest.raises(ValueError, match="middleware boom"):
        await mw.dispatch(Request(scope), lambda _req: failing_app(scope, None, None))


@pytest.mark.asyncio
async def test_google_exchange_invalid_json_and_validation_fields(tmp_path: Path) -> None:
    db_path = tmp_path / "google_err.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path.as_posix()}",
        jwt_secret="test-jwt-secret-must-be-32-chars!!",
        service_jwt_secret="test-svc-secret-must-be-32-chars!",
        refresh_token_pepper="test-pepper-32-chars-minimum-ok!",
        google_oauth_enabled=True,
        google_client_id="cid",
        google_client_secret="csec",
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            bad_json = await client.post(
                "/api/v1/auth/google/exchange",
                content=b"{not-json",
                headers={"Content-Type": "application/json"},
            )
            assert bad_json.status_code == 422
            assert bad_json.json()["error"]["code"] == "VALIDATION_ERROR"

            bad_schema = await client.post(
                "/api/v1/auth/google/exchange",
                json={"code": ""},
            )
            assert bad_schema.status_code == 422
            assert bad_schema.json()["error"]["code"] == "VALIDATION_ERROR"


@pytest.mark.asyncio
async def test_google_oauth_adapter_error_paths() -> None:
    assert _extract_unverified_id_token_claims("bad") is None
    assert _extract_unverified_id_token_claims("a.!!!.c") is None
    b64_list = base64.urlsafe_b64encode(b"[1,2]").rstrip(b"=").decode()
    assert _extract_unverified_id_token_claims(f"a.{b64_list}.c") is None

    def make_client(handler) -> HttpGoogleOAuthClient:
        return HttpGoogleOAuthClient(
            client_id="cid",
            client_secret="sec",
            redirect_uri="http://localhost/cb",
            transport=httpx.MockTransport(handler),
        )

    # 1. Token network error -> 503 GOOGLE_UNAVAILABLE
    def net_err(_req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down")

    with pytest.raises(DomainError) as exc:
        await make_client(net_err).exchange_code(code="c", code_verifier="v")
    assert exc.value.code == "GOOGLE_UNAVAILABLE"

    # 2. Token 500 -> 503; 3. Token missing access_token -> 401; 4. Nonce mismatch -> 401
    with pytest.raises(DomainError) as exc:
        await make_client(lambda _r: httpx.Response(502)).exchange_code(code="c", code_verifier="v")
    assert exc.value.status_code == 503

    with pytest.raises(DomainError) as exc:
        await make_client(lambda _r: httpx.Response(200, json={})).exchange_code(
            code="c", code_verifier="v"
        )
    assert exc.value.code == "GOOGLE_CODE_INVALID"

    id_tok_payload = (
        base64.urlsafe_b64encode(json.dumps({"nonce": "wrong"}).encode())
        .rstrip(b"=")
        .decode()
    )
    with pytest.raises(DomainError) as exc:
        await make_client(
            lambda _r: httpx.Response(
                200, json={"access_token": "at", "id_token": f"h.{id_tok_payload}.s"}
            )
        ).exchange_code(code="c", code_verifier="v", expected_nonce="expected")
    assert exc.value.code == "GOOGLE_CODE_INVALID"

    # 5. Userinfo network error, 5xx, non-200
    def info_err(req: httpx.Request) -> httpx.Response:
        if "token" in str(req.url):
            return httpx.Response(200, json={"access_token": "at"})
        raise httpx.ConnectError("userinfo down")

    with pytest.raises(DomainError) as exc:
        await make_client(info_err).exchange_code(code="c", code_verifier="v")
    assert exc.value.status_code == 503

    for info_status, expected_status in [(500, 503), (401, 401)]:
        def info_bad(req: httpx.Request, code: int = info_status) -> httpx.Response:
            if "token" in str(req.url):
                return httpx.Response(200, json={"access_token": "at"})
            return httpx.Response(code)

        with pytest.raises(DomainError) as exc:
            await make_client(info_bad).exchange_code(code="c", code_verifier="v")
        assert exc.value.status_code == expected_status


@pytest.mark.asyncio
async def test_identity_client_error_paths() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/api/v1/auth/register":
            return httpx.Response(500, text="plain error")
        return httpx.Response(400, json={"error": {"code": "BAD_REQ", "message": "oops"}})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://identity",
    ) as http:
        no_secret = IdentityClientAdapter(http)
        with pytest.raises(ValueError, match="service_jwt_secret"):
            await no_secret.internal_get_user("u1")

        client = IdentityClientAdapter(http, service_jwt_secret="s" * 32)
        with pytest.raises(IdentityClientError) as exc:
            await client.register("alice", "Password123!")
        assert exc.value.code == "HTTP_ERROR"

        for coro in (
            client.login("alice", "Password123!"),
            client.get_me("tok"),
            client.lookup_by_username("tok", "alice"),
            client.internal_get_user("u1"),
        ):
            with pytest.raises(IdentityClientError) as err:
                await coro
            assert err.value.code == "BAD_REQ"


@pytest.mark.asyncio
async def test_use_case_edge_branches_and_security_malformed() -> None:
    # Security malformed cases
    assert verify_password("pw", "pbkdf2_sha256$notint$aa$bb") is False
    with pytest.raises(DomainError):
        verify_jwt("not!b64.not!b64.not!b64", secret="s" * 32, expected_audience="webchat")
    no_sub = sign_jwt({"aud": "webchat", "exp": 9_999_999_999}, "s" * 32)
    with pytest.raises(DomainError):
        verify_jwt(no_sub, secret="s" * 32, expected_audience="webchat")

    # _derive_google_username short local part
    assert _derive_google_username("a@example.com").startswith("user_a_")

    # GoogleOAuthUseCase incomplete dependencies
    g = GoogleOAuthUseCase(enabled=True)
    with pytest.raises(DomainError) as exc:
        await g.start_flow()
    assert exc.value.status_code == 503
    with pytest.raises(DomainError) as exc:
        await g.exchange_code(code="c", state="s", cookie_value="v")
    assert exc.value.status_code == 503

    # Fake repos for RefreshSessionUseCase, LogoutUseCase, RevokeTokensUseCase edge cases
    now = datetime.now(UTC)

    class FakeTokens:
        token_ttl_seconds = 3600
        refresh_token_ttl_seconds = 86400

        def hash_refresh_token(self, raw: str) -> str:
            return raw

        def generate_refresh_token(self) -> str:
            return "new-raw"

        def issue_user_token(self, *, user_id: str, username: str) -> str:
            return f"jwt:{user_id}"

        def verify_user_token(self, token: str) -> dict:
            raise DomainError("UNAUTHENTICATED", "bad", 401)

    class FakeUsers:
        async def get_by_id(self, user_id: str) -> UserRecord | None:
            if user_id == "u1":
                return UserRecord(id="u1", username="alice", password_hash="h", created_at=now)
            return None

    class FakeRefreshRepo:
        def __init__(self, record: RefreshTokenRecord | None, rotate_ok: bool = True) -> None:
            self.record = record
            self.rotate_ok = rotate_ok
            self.revoked_families: list[str] = []

        async def get_by_hash(self, token_hash: str) -> RefreshTokenRecord | None:
            return self.record

        async def revoke_family(self, family_id: str, when: datetime) -> int:
            self.revoked_families.append(family_id)
            return 1

        async def rotate_token(self, **kwargs):
            return SimpleNamespace(id="new-id") if self.rotate_ok else None

    expired_rec = RefreshTokenRecord(
        id="r1",
        user_id="u1",
        family_id="fam1",
        token_hash="h1",
        expires_at=now - timedelta(seconds=5),
        revoked_at=None,
    )
    with pytest.raises(DomainError) as exc:
        uc = RefreshSessionUseCase(FakeUsers(), FakeTokens(), FakeRefreshRepo(expired_rec))
        await uc.execute("h1")
    assert exc.value.status_code == 401

    orphan_rec = RefreshTokenRecord(
        id="r2",
        user_id="missing-user",
        family_id="fam2",
        token_hash="h2",
        expires_at=now + timedelta(hours=1),
        revoked_at=None,
    )
    with pytest.raises(DomainError) as exc:
        uc = RefreshSessionUseCase(FakeUsers(), FakeTokens(), FakeRefreshRepo(orphan_rec))
        await uc.execute("h2")
    assert exc.value.status_code == 401

    race_rec = RefreshTokenRecord(
        id="r3",
        user_id="u1",
        family_id="fam3",
        token_hash="h3",
        expires_at=now + timedelta(hours=1),
        revoked_at=None,
    )
    with pytest.raises(DomainError) as exc:
        uc = RefreshSessionUseCase(
            FakeUsers(), FakeTokens(), FakeRefreshRepo(race_rec, rotate_ok=False)
        )
        await uc.execute("h3")
    assert exc.value.status_code == 401

    # Logout with invalid access token should not raise
    revocation_store = InMemorySessionRevocationStore()
    logout_uc = LogoutUseCase(FakeTokens(), FakeRefreshRepo(None), revocation_store)
    await logout_uc.execute("h", "bad-jwt")

    # Revoke specific refresh token owned by another user -> 0; owned by caller -> 1
    revoke_uc = RevokeTokensUseCase(FakeTokens(), FakeRefreshRepo(race_rec), revocation_store)
    assert await revoke_uc.execute(
        user_id="other-user", refresh_token="h3", revoke_all=False
    ) == 0
    assert await revoke_uc.execute(
        user_id="u1", refresh_token="h3", revoke_all=False
    ) == 1

    # Ensure AsyncSession typing check doesn't warn unused
    assert AsyncSession is not None


@h_settings(max_examples=40, deadline=None)
@given(st.from_regex(r"[A-Za-z0-9_]{3,32}", fullmatch=True))
def test_property_normalize_username_valid(raw: str) -> None:
    normalized = normalize_username(raw)
    assert normalized == raw.lower()
    assert 3 <= len(normalized) <= 32
    with pytest.raises(DomainError):
        normalize_username(f" {raw} ")


@h_settings(max_examples=5, deadline=None)
@given(
    username=st.from_regex(r"[a-z][a-z0-9_]{2,15}", fullmatch=True),
    password=st.text(min_size=8, max_size=32),
)
def test_property_jwt_and_password_roundtrip(username: str, password: str) -> None:
    secret = "property-test-secret-32-chars-min!"
    tok = issue_access_token(user_id="u-prop", username=username, secret=secret, now=1_700_000_000)
    claims = verify_jwt(tok, secret=secret, expected_audience="webchat", now=1_700_000_100)
    assert claims["username"] == username
    pw_hash = hash_password(password)
    assert verify_password(password, pw_hash) is True


@pytest.mark.asyncio
async def test_google_4digit_tag_and_collision_retry() -> None:
    import re

    from app.domain.models import GoogleUserInfo, OAuthFlowRecord

    derived = _derive_google_username("tuan.nguyen@gmail.com")
    assert re.fullmatch(r"tuan_nguyen_\d{4}", derived)

    now = datetime.now(UTC)
    cookie_secret = "google-cookie-secret-32-chars-ok!!"
    state = "state-value-123"
    cookie_val = sign_jwt(
        {
            "sub": "h",
            "state": state,
            "aud": "google-oauth-flow",
            "iss": "webchat-identity",
            "iat": int(now.timestamp()),
            "exp": int(now.timestamp()) + 300,
        },
        cookie_secret,
    )

    class FakeFlowRepo:
        async def create_flow(self, **_kwargs):
            return None

        async def consume_flow(self, _h: str, _when: datetime):
            return OAuthFlowRecord(
                id="f1",
                state_hash="h",
                code_verifier="v",
                nonce="n",
                expires_at=now + timedelta(minutes=5),
            )

    class FakeGoogleClient:
        def build_authorize_url(self, **_kwargs):
            return "https://example.com"

        async def exchange_code(self, **_kwargs):
            return GoogleUserInfo(sub="sub-1", email="tuan@gmail.com", email_verified=True)

    class FakeOAuthRepo:
        def __init__(self) -> None:
            self.attempts = 0

        async def get_user_by_provider(self, _p: str, _s: str):
            return None

        async def create_user_with_oauth(self, **kwargs):
            self.attempts += 1
            if self.attempts == 1:
                raise DomainError("USERNAME_TAKEN", "Username đã được sử dụng.", 409)
            return UserRecord(
                id="u-g",
                username=kwargs["username"],
                password_hash="!oauth_only",
                created_at=now,
            )

    class FakeTokens:
        token_ttl_seconds = 3600
        refresh_token_ttl_seconds = 86400

        def hash_refresh_token(self, raw: str) -> str:
            return raw

        def generate_refresh_token(self) -> str:
            return "ref-raw"

        def issue_user_token(self, *, user_id: str, username: str) -> str:
            return f"jwt:{user_id}:{username}"

    class FakeRefreshRepo:
        async def create_token(self, **_kwargs):
            return None

    oauth_repo = FakeOAuthRepo()
    uc = GoogleOAuthUseCase(
        enabled=True,
        cookie_secret=cookie_secret,
        flow_repo=FakeFlowRepo(),
        oauth_identity_repo=oauth_repo,
        google_client=FakeGoogleClient(),
        tokens=FakeTokens(),
        refresh_repo=FakeRefreshRepo(),
    )
    session = await uc.exchange_code(code="c", state=state, cookie_value=cookie_val)
    assert oauth_repo.attempts == 2
    assert re.fullmatch(r"tuan_\d{4}", session.user.username)

