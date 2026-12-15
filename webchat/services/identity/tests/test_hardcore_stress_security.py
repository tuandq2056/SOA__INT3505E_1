"""Hardcore stress, concurrency race, contract fuzzing, security & chaos suite for Identity.

Covers 4 layers strictly scoped to the Identity microservice:
1. Concurrency & race-condition hammer (50x register collision, 20x refresh, 20x OAuth state).
2. Negative/boundary fuzzing & strict OpenAPI ErrorResponse validation (no 500s).
3. Security / OWASP API probes (JWT tampering, audience confusion, CRLF header injection).
4. Transactional outbox chaos & recovery (broker failure preserves unpublished events).
"""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.adapters.outbound.google_oauth_adapter import HttpGoogleOAuthClient
from app.adapters.outbound.postgres_repository import (
    PostgresOutboxRepository,
    PostgresRefreshTokenRepository,
    PostgresUserRepository,
)
from app.adapters.outbound.security_adapter import Pbkdf2PasswordHasher
from app.application.use_cases import DispatchOutboxUseCase
from app.config import Settings
from app.db import Base
from app.domain.security import sign_jwt
from app.main import create_app
from app.models import IdentityOutboxModel, RefreshTokenModel, UserModel

OPENAPI_PATH = Path(__file__).resolve().parents[3] / "contracts" / "openapi.yaml"


def _make_settings(tmp_path: Path, **overrides) -> Settings:
    db_file = tmp_path / "hardcore_identity.db"
    kwargs: dict = {
        "database_url": f"sqlite+aiosqlite:///{db_file.as_posix()}",
        "jwt_secret": "hardcore-user-jwt-secret-32chars-min",
        "service_jwt_secret": "hardcore-service-jwt-secret-32chars",
        "auto_create_tables": False,
    }
    kwargs.update(overrides)
    return Settings(**kwargs)


async def _init_wal_db(database_url: str) -> None:
    engine = create_async_engine(database_url, future=True)

    @event.listens_for(engine.sync_engine, "connect")
    def _set_sqlite_pragma(dbapi_conn, _record):
        cursor = dbapi_conn.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA busy_timeout=10000")
        cursor.close()

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await engine.dispose()


@pytest_asyncio.fixture(loop_scope="function")
async def hardcore_client(tmp_path: Path):
    settings = _make_settings(tmp_path)
    await _init_wal_db(settings.database_url)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        @event.listens_for(app.state.engine.sync_engine, "connect")
        def _pragma(dbapi_conn, _record):
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA busy_timeout=10000")
            cur.close()

        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="https://identity.local",
        ) as ac:
            yield ac, settings, app


def _assert_error_envelope(res: httpx.Response, expected_codes: set[str] | None = None) -> None:
    assert res.status_code < 500, f"Unexpected 5xx: {res.status_code} {res.text}"
    body = res.json()
    assert set(body.keys()) == {"request_id", "error"}
    uuid.UUID(body["request_id"])
    assert res.headers.get("X-Request-ID") == body["request_id"]
    err = body["error"]
    assert isinstance(err["code"], str) and err["code"]
    assert isinstance(err["message"], str) and err["message"]
    assert set(err.keys()) <= {"code", "message", "fields", "related_id"}
    if expected_codes is not None:
        assert err["code"] in expected_codes, f"Got {err['code']} not in {expected_codes}"


# ---------------------------------------------------------------------------
# Layer 1: Concurrency & Race-Condition Hammer
# ---------------------------------------------------------------------------


async def test_concurrent_register_case_collision_50x(hardcore_client) -> None:
    ac, settings, _ = hardcore_client
    variants = [
        "Race_User_01" if i % 3 == 0 else ("RACE_USER_01" if i % 3 == 1 else "race_user_01")
        for i in range(50)
    ]

    responses = await asyncio.gather(
        *[
            ac.post("/api/v1/auth/register", json={"username": name, "password": "Password123!"})
            for name in variants
        ]
    )

    created = [r for r in responses if r.status_code == 201]
    conflicts = [r for r in responses if r.status_code == 409]
    assert len(created) == 1, f"Expected exactly 1 winner, got {[r.status_code for r in responses]}"
    assert len(conflicts) == 49
    for c in conflicts:
        _assert_error_envelope(c, {"USERNAME_TAKEN"})

    # Verify DB holds exactly 1 user and 1 outbox event
    engine = create_async_engine(settings.database_url, future=True)
    async with engine.connect() as conn:
        users = (await conn.execute(select(UserModel))).all()
        outbox = (await conn.execute(select(IdentityOutboxModel))).all()
    await engine.dispose()
    assert len(users) == 1
    assert len(outbox) == 1


async def test_concurrent_refresh_rotation_race_20x(hardcore_client) -> None:
    ac, settings, _ = hardcore_client
    await ac.post(
        "/api/v1/auth/register",
        json={"username": "race_refresh", "password": "Password123!"},
    )
    login = await ac.post(
        "/api/v1/auth/login",
        json={"username": "race_refresh", "password": "Password123!"},
    )
    rt = login.json()["refresh_token"]

    results = await asyncio.gather(
        *[ac.post("/api/v1/auth/refresh", json={"refresh_token": rt}) for _ in range(20)]
    )

    wins = [r for r in results if r.status_code == 200]
    rejected = [r for r in results if r.status_code == 401]
    assert len(wins) <= 1, f"Atomic rotation must allow at most 1 winner, got {len(wins)}"
    assert len(wins) + len(rejected) == 20
    for r in rejected:
        _assert_error_envelope(r, {"UNAUTHENTICATED"})

    # Reuse detection must have revoked the entire token family (including winner's rotated token)
    if wins:
        follow_up = await ac.post(
            "/api/v1/auth/refresh",
            json={"refresh_token": wins[0].json()["refresh_token"]},
        )
        assert follow_up.status_code == 401
        _assert_error_envelope(follow_up, {"UNAUTHENTICATED"})

    engine = create_async_engine(settings.database_url, future=True)
    async with engine.connect() as conn:
        revoked_ats = (await conn.execute(select(RefreshTokenModel.revoked_at))).scalars().all()
    await engine.dispose()
    assert len(revoked_ats) >= 1
    assert all(rv is not None for rv in revoked_ats)


async def test_concurrent_google_oauth_state_race_20x(tmp_path: Path) -> None:
    settings = _make_settings(
        tmp_path,
        google_oauth_enabled=True,
        google_client_id="cid-race",
        google_client_secret="csec-race",
        google_redirect_uri="https://identity.local/api/v1/auth/google/callback",
        google_cookie_secure=True,
    )
    await _init_wal_db(settings.database_url)

    def mock_google(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://oauth2.googleapis.com/token":
            return httpx.Response(200, json={"access_token": "tok", "token_type": "Bearer"})
        if str(request.url) == "https://openidconnect.googleapis.com/v1/userinfo":
            return httpx.Response(
                200,
                json={"sub": "sub-race-1", "email": "race@example.com", "email_verified": True},
            )
        return httpx.Response(404)

    app = create_app(settings)
    app.state.google_oauth_client = HttpGoogleOAuthClient(
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        redirect_uri=settings.google_redirect_uri,
        transport=httpx.MockTransport(mock_google),
    )

    async with app.router.lifespan_context(app):
        @event.listens_for(app.state.engine.sync_engine, "connect")
        def _pragma(dbapi_conn, _record):
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA busy_timeout=10000")
            cur.close()

        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="https://identity.local",
            follow_redirects=False,
        ) as ac:
            start = await ac.get("/api/v1/auth/google/start")
            state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
            flow_cookie = start.cookies["wc_google_flow"]

            async def attempt():
                return await ac.post(
                    "/api/v1/auth/google/exchange",
                    json={"code": "code-race", "state": state},
                    headers={"Cookie": f"wc_google_flow={flow_cookie}"},
                )

            results = await asyncio.gather(*[attempt() for _ in range(20)])
            wins = [r for r in results if r.status_code == 200]
            replays = [r for r in results if r.status_code == 400]
            assert len(wins) == 1
            assert len(replays) == 19
            for r in replays:
                _assert_error_envelope(r, {"OAUTH_STATE_INVALID"})


# ---------------------------------------------------------------------------
# Layer 2: Contract Fuzzing & Negative Boundary Storm
# ---------------------------------------------------------------------------


async def test_negative_boundary_and_malformed_fuzz_storm(hardcore_client) -> None:
    ac, _, _ = hardcore_client

    bad_register_payloads: list[object] = [
        {},
        {"username": "ab", "password": "Password123!"},
        {"username": "a" * 33, "password": "Password123!"},
        {"username": "bad-dash", "password": "Password123!"},
        {"username": "tuấn_việt", "password": "Password123!"},
        {"username": "user\x00null", "password": "Password123!"},
        {"username": "valid_user", "password": "😀" * 7},
        {"username": "valid_user", "password": "p" * 129},
        {"username": "valid_user", "password": "Pass word1!"},
        {"username": "valid_user", "password": "password123!"},
        {"username": "valid_user", "password": "PASSWORD123!"},
        {"username": "valid_user", "password": "Password!@#"},
        {"username": "valid_user", "password": "Password123"},
        {"username": 12345, "password": "Password123!"},
        {"username": "valid_user", "password": ["list"]},
        {"username": "valid_user", "password": "Password123!", "is_admin": True},
        [],
        "just-a-string",
    ]
    for payload in bad_register_payloads:
        res = await ac.post("/api/v1/auth/register", json=payload)
        assert res.status_code == 422
        _assert_error_envelope(res, {"VALIDATION_ERROR"})

    # Raw invalid JSON body on every POST endpoint
    for path in (
        "/api/v1/auth/register",
        "/api/v1/auth/login",
        "/api/v1/auth/refresh",
        "/api/v1/auth/logout",
        "/api/v1/auth/revoke",
    ):
        res = await ac.post(
            path,
            content=b"{not-valid-json",
            headers={"Content-Type": "application/json"},
        )
        assert res.status_code in (401, 422)
        _assert_error_envelope(res, {"UNAUTHENTICATED", "VALIDATION_ERROR"})

    # Boundary lengths: 3-char & 32-char usernames, 8-astral-char & 128-char passwords succeed
    u_min = await ac.post(
        "/api/v1/auth/register",
        json={"username": "u_3", "password": "Aa1!" + ("😀" * 4)},
    )
    assert u_min.status_code == 201
    assert set(u_min.json().keys()) == {"id", "username"}

    u_max = await ac.post(
        "/api/v1/auth/register",
        json={"username": "x" * 32, "password": "Aa1!" + ("p" * 124)},
    )
    assert u_max.status_code == 201


# ---------------------------------------------------------------------------
# Layer 3: Security & OWASP API Top 10 Probes
# ---------------------------------------------------------------------------


async def test_security_jwt_tampering_enumeration_and_header_injection(hardcore_client) -> None:
    ac, settings, _ = hardcore_client

    reg = await ac.post(
        "/api/v1/auth/register",
        json={"username": "sec_victim", "password": "Secret_Pass1!"},
    )
    victim_id = reg.json()["id"]
    await ac.post(
        "/api/v1/auth/register",
        json={"username": "sec_attacker", "password": "Password123!"},
    )
    attacker_login = await ac.post(
        "/api/v1/auth/login",
        json={"username": "sec_attacker", "password": "Password123!"},
    )
    victim_login = await ac.post(
        "/api/v1/auth/login",
        json={"username": "sec_victim", "password": "Secret_Pass1!"},
    )

    # 1. Tampered signature, alg=none, wrong key, expired, missing sub, wrong aud
    valid_token = victim_login.json()["access_token"]
    h, p, s = valid_token.split(".")
    tampered_sig = f"{h}.{p}.{'A' * len(s)}"
    alg_none = (
        "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0."
        f"{p}."
    )
    wrong_key_user_tok = sign_jwt(
        {"sub": victim_id, "username": "sec_victim", "aud": "webchat", "exp": 9_999_999_999},
        settings.service_jwt_secret,
    )
    expired_tok = sign_jwt(
        {
            "sub": victim_id,
            "username": "sec_victim",
            "aud": "webchat",
            "iss": settings.jwt_issuer,
            "exp": 1_000_000,
        },
        settings.jwt_secret,
    )
    svc_aud_on_user_route = sign_jwt(
        {
            "sub": "social",
            "aud": "identity-internal",
            "iss": settings.jwt_issuer,
            "exp": 9_999_999_999,
        },
        settings.jwt_secret,
    )

    for bad_auth in (
        f"Bearer {tampered_sig}",
        f"Bearer {alg_none}",
        f"Bearer {wrong_key_user_tok}",
        f"Bearer {expired_tok}",
        f"Bearer {svc_aud_on_user_route}",
        "Basic dXNlcjpwYXNz",
        "Bearer   ",
    ):
        r = await ac.get("/api/v1/users/me", headers={"Authorization": bad_auth})
        assert r.status_code == 401
        _assert_error_envelope(r, {"UNAUTHENTICATED"})

    # Browser token rejected on /internal/v1/*
    r_int = await ac.get(
        f"/internal/v1/users/{victim_id}",
        headers={"Authorization": f"Bearer {valid_token}"},
    )
    assert r_int.status_code == 401
    _assert_error_envelope(r_int, {"UNAUTHENTICATED"})

    # 2. Account enumeration parity (nonexistent vs wrong password vs bad username format)
    e1 = await ac.post("/api/v1/auth/login", json={"username": "no_such_user", "password": "x"})
    e2 = await ac.post("/api/v1/auth/login", json={"username": "sec_victim", "password": "wrong"})
    e3 = await ac.post("/api/v1/auth/login", json={"username": "?", "password": "x"})
    assert e1.status_code == e2.status_code == e3.status_code == 401
    assert e1.json()["error"] == e2.json()["error"] == e3.json()["error"]

    # 3. CRLF / XSS / SQLi X-Request-ID normalized strictly to UUIDv4
    for dirty_rid in (
        "bad\r\nX-Injected: evil",
        "<script>alert(1)</script>",
        "' OR 1=1 --",
    ):
        r = await ac.get("/api/v1/users/me", headers={"X-Request-ID": dirty_rid})
        _assert_error_envelope(r, {"UNAUTHENTICATED"})
        assert uuid.UUID(r.headers["X-Request-ID"]).version == 4

    # 4. Cross-user refresh revoke isolation
    cross = await ac.post(
        "/api/v1/auth/revoke",
        headers={"Authorization": f"Bearer {attacker_login.json()['access_token']}"},
        json={"refresh_token": victim_login.json()["refresh_token"]},
    )
    assert cross.status_code == 200
    assert cross.json() == {"revoked": 0}
    victim_still_ok = await ac.post(
        "/api/v1/auth/refresh",
        json={"refresh_token": victim_login.json()["refresh_token"]},
    )
    assert victim_still_ok.status_code == 200


async def test_identity_integrity_and_anti_hijack_invariants(tmp_path: Path) -> None:
    """Guarantees zero identity confusion, no OAuth email takeover, and strict claim checks."""
    settings = _make_settings(
        tmp_path,
        jwt_secret="user-jwt-secret-strong-32-bytes!!",
        service_jwt_secret="internal-svc-secret-strong-32b!!",
        google_oauth_enabled=True,
        google_client_id="cid-sec",
        google_client_secret="csec-sec",
        google_redirect_uri="https://identity.local/api/v1/auth/google/callback",
        google_cookie_secure=True,
    )
    await _init_wal_db(settings.database_url)

    google_profile = {
        "sub": "google-sub-fixed-001",
        "email": "alice@example.com",
        "email_verified": True,
    }

    def mock_google(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://oauth2.googleapis.com/token":
            return httpx.Response(200, json={"access_token": "gtok", "token_type": "Bearer"})
        if str(request.url) == "https://openidconnect.googleapis.com/v1/userinfo":
            return httpx.Response(200, json=google_profile)
        return httpx.Response(404)

    app = create_app(settings)
    app.state.google_oauth_client = HttpGoogleOAuthClient(
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        redirect_uri=settings.google_redirect_uri,
        transport=httpx.MockTransport(mock_google),
    )

    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="https://identity.local",
            follow_redirects=False,
        ) as ac:
            # 1. Local password user 'alice' must NEVER be hijacked by Google email 'alice@...'
            local_alice = await ac.post(
                "/api/v1/auth/register",
                json={"username": "alice", "password": "Alice_Local_Password1!"},
            )
            assert local_alice.status_code == 201
            local_alice_id = local_alice.json()["id"]

            s1 = await ac.get("/api/v1/auth/google/start")
            state1 = parse_qs(urlparse(s1.headers["location"]).query)["state"][0]
            cookie1 = s1.cookies["wc_google_flow"]

            # Cross-session state fixation: mix state1 with cookie2 -> 400 + clears cookie
            s2 = await ac.get("/api/v1/auth/google/start")
            state2 = parse_qs(urlparse(s2.headers["location"]).query)["state"][0]
            cookie2 = s2.cookies["wc_google_flow"]

            mixed = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "code-x", "state": state1},
                headers={"Cookie": f"wc_google_flow={cookie2}"},
            )
            assert mixed.status_code == 400
            _assert_error_envelope(mixed, {"OAUTH_STATE_INVALID"})
            assert "Max-Age=0" in mixed.headers.get("set-cookie", "")

            # Tampered flow cookie -> 400 OAUTH_STATE_INVALID
            tampered_cookie = cookie1[:-4] + ("AAAA" if not cookie1.endswith("AAAA") else "BBBB")
            bad_sig = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "code-x", "state": state1},
                headers={"Cookie": f"wc_google_flow={tampered_cookie}"},
            )
            assert bad_sig.status_code == 400
            _assert_error_envelope(bad_sig, {"OAUTH_STATE_INVALID"})

            # Valid Google exchange creates a DISTINCT user from local 'alice'
            g_ok = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "code-ok", "state": state1},
                headers={"Cookie": f"wc_google_flow={cookie1}"},
            )
            assert g_ok.status_code == 200
            google_user = g_ok.json()["user"]
            assert google_user["id"] != local_alice_id
            assert google_user["username"] != "alice"
            assert set(google_user.keys()) == {"id", "username"}

            # 2. Same Google 'sub' with changed email still resolves to the SAME identity
            google_profile["email"] = "alice.renamed@example.com"
            g_again = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "code-ok-2", "state": state2},
                headers={"Cookie": f"wc_google_flow={cookie2}"},
            )
            assert g_again.status_code == 200
            assert g_again.json()["user"] == google_user

            # 3. Password login cannot hijack a passwordless Google account
            for guess in ("", "password", "alice_local_password"):
                pw_try = await ac.post(
                    "/api/v1/auth/login",
                    json={"username": google_user["username"], "password": guess or "x"},
                )
                assert pw_try.status_code == 401
                _assert_error_envelope(pw_try, {"INVALID_CREDENTIALS"})

            # 4. Unverified Google email MUST be rejected with 401 GOOGLE_CODE_INVALID
            google_profile["sub"] = "google-sub-unverified"
            google_profile["email_verified"] = False
            s3 = await ac.get("/api/v1/auth/google/start")
            state3 = parse_qs(urlparse(s3.headers["location"]).query)["state"][0]
            cookie3 = s3.cookies["wc_google_flow"]
            unverified = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "code-unverified", "state": state3},
                headers={"Cookie": f"wc_google_flow={cookie3}"},
            )
            assert unverified.status_code == 401
            _assert_error_envelope(unverified, {"GOOGLE_CODE_INVALID"})

            # 5. Issuer spoofing, unknown sub, and cross-secret internal confusion
            bad_iss = sign_jwt(
                {
                    "sub": local_alice_id,
                    "username": "alice",
                    "aud": "webchat",
                    "iss": "evil-issuer",
                    "exp": 9_999_999_999,
                },
                settings.jwt_secret,
            )
            ghost_sub = sign_jwt(
                {
                    "sub": str(uuid.uuid4()),
                    "username": "ghost",
                    "aud": "webchat",
                    "iss": settings.jwt_issuer,
                    "exp": 9_999_999_999,
                },
                settings.jwt_secret,
            )
            forged_internal_with_user_secret = sign_jwt(
                {
                    "sub": "social",
                    "aud": "identity-internal",
                    "iss": settings.jwt_issuer,
                    "exp": 9_999_999_999,
                },
                settings.jwt_secret,
            )
            for bad_tok in (bad_iss, ghost_sub):
                r = await ac.get("/api/v1/users/me", headers={"Authorization": f"Bearer {bad_tok}"})
                assert r.status_code == 401
                _assert_error_envelope(r, {"UNAUTHENTICATED"})

            r_forge_int = await ac.get(
                f"/internal/v1/users/{local_alice_id}",
                headers={"Authorization": f"Bearer {forged_internal_with_user_secret}"},
            )
            assert r_forge_int.status_code == 401
            _assert_error_envelope(r_forge_int, {"UNAUTHENTICATED"})

            # 6. Case-insensitive lookup never leaks private fields
            lookup = await ac.get(
                "/api/v1/users/by-username/ALICE",
                headers={"Authorization": f"Bearer {g_ok.json()['access_token']}"},
            )
            assert lookup.status_code == 200
            assert lookup.json() == {"id": local_alice_id, "username": "alice"}


# ---------------------------------------------------------------------------
# Layer 4: Outbox Chaos & Recovery Resilience
# ---------------------------------------------------------------------------


async def test_outbox_chaos_broker_outage_and_recovery(tmp_path: Path) -> None:
    settings = _make_settings(tmp_path)
    await _init_wal_db(settings.database_url)
    engine = create_async_engine(settings.database_url, future=True)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    hasher = Pbkdf2PasswordHasher()

    class FlakyBroker:
        def __init__(self) -> None:
            self.fail = True
            self.delivered: list[str] = []

        async def publish(self, channel: str, message: str) -> None:
            if self.fail:
                raise ConnectionError("Redis connection refused")
            self.delivered.append(message)

        async def close(self) -> None:
            return None

    broker = FlakyBroker()

    async with session_factory() as db:
        users = PostgresUserRepository(db)
        refresh_repo = PostgresRefreshTokenRepository(db)
        outbox = PostgresOutboxRepository(db)

        u1 = await users.create_user("chaos_u1", hasher.hash_password("example123"))
        u2 = await users.create_user("chaos_u2", hasher.hash_password("example123"))
        await refresh_repo.create_token(
            user_id=u1.id,
            family_id="fam-chaos",
            token_hash="e" * 64,
            expires_at=datetime.now(UTC) + timedelta(days=1),
        )
        await refresh_repo.revoke_all_for_user(u1.id, datetime.now(UTC))

        # Outage: dispatch fails, events MUST stay unpublished in DB
        use_case = DispatchOutboxUseCase(outbox_repo=outbox, broker=broker)
        try:
            await use_case.execute()
            raise AssertionError("Expected ConnectionError during broker outage")
        except ConnectionError:
            pass
        assert len(await outbox.fetch_unpublished()) == 3

        # Recovery: Redis comes back -> all 3 events delivered in order and marked published
        broker.fail = False
        dispatched = await use_case.execute()
        assert dispatched == 3
        assert len(broker.delivered) == 3
        assert [json.loads(m)["type"] for m in broker.delivered] == [
            "identity.user.created",
            "identity.user.created",
            "identity.session.revoked",
        ]
        assert json.loads(broker.delivered[1])["aggregate_id"] == u2.id
        assert await outbox.fetch_unpublished() == []

    await engine.dispose()


async def test_security_hardening_bruteforce_revocation_oauth_string_and_prod_secrets(
    tmp_path: Path,
) -> None:
    """Tests active defenses: brute-force 429, immediate JWT kill, strict OAuth, prod guard."""
    # 1. Production mode MUST refuse weak/default/identical JWT secrets on startup
    for bad_cfg in (
        {"environment": "production", "jwt_secret": "dev-webchat-jwt-secret-change-me-32chars"},
        {"environment": "production", "jwt_secret": "short-secret"},
        {
            "environment": "production",
            "jwt_secret": "a-very-strong-unique-32plus-char-key-one!",
            "service_jwt_secret": "a-very-strong-unique-32plus-char-key-one!",
        },
    ):
        try:
            create_app(_make_settings(tmp_path, **bad_cfg))
            raise AssertionError(f"Expected ValueError for weak production config: {bad_cfg}")
        except ValueError:
            pass

    settings = _make_settings(
        tmp_path,
        login_max_attempts=5,
        login_window_seconds=60,
        google_oauth_enabled=True,
        google_client_id="cid-hard",
        google_client_secret="csec-hard",
        google_redirect_uri="https://identity.local/api/v1/auth/google/callback",
        google_cookie_secure=True,
    )
    await _init_wal_db(settings.database_url)

    userinfo_payload: dict[str, object] = {
        "sub": "google-sub-trap",
        "email": "trap@example.com",
        "email_verified": "false",
    }
    token_payload: dict[str, object] = {"access_token": "gtok", "token_type": "Bearer"}

    def mock_google(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://oauth2.googleapis.com/token":
            return httpx.Response(200, json=token_payload)
        if str(request.url) == "https://openidconnect.googleapis.com/v1/userinfo":
            return httpx.Response(200, json=userinfo_payload)
        return httpx.Response(404)

    app = create_app(settings)
    app.state.google_oauth_client = HttpGoogleOAuthClient(
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        redirect_uri=settings.google_redirect_uri,
        transport=httpx.MockTransport(mock_google),
    )

    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="https://identity.local",
            follow_redirects=False,
        ) as ac:
            # 2. Failed-login brute-force lockout -> 429 RATE_LIMITED + Retry-After
            await ac.post(
                "/api/v1/auth/register",
                json={"username": "bf_target", "password": "RealPassword123!"},
            )
            await ac.post(
                "/api/v1/auth/register",
                json={"username": "bf_bystander", "password": "OtherPassword123!"},
            )
            for i in range(5):
                bad = await ac.post(
                    "/api/v1/auth/login",
                    json={"username": "bf_target", "password": f"wrong_{i}"},
                )
                assert bad.status_code == 401
                assert bad.headers.get("cache-control") == "no-store"
                assert bad.headers.get("x-content-type-options") == "nosniff"

            locked = await ac.post(
                "/api/v1/auth/login",
                json={"username": "BF_TARGET", "password": "RealPassword123!"},
            )
            assert locked.status_code == 429
            _assert_error_envelope(locked, {"RATE_LIMITED"})
            assert int(locked.headers["retry-after"]) >= 1

            # Bystander account is unaffected by attacker locking bf_target
            bystander = await ac.post(
                "/api/v1/auth/login",
                json={"username": "bf_bystander", "password": "OtherPassword123!"},
            )
            assert bystander.status_code == 200

            # 3. Immediate JWT access token invalidation on /logout (with Bearer) and /revoke
            bystander_tok1 = bystander.json()["access_token"]
            bystander_rt1 = bystander.json()["refresh_token"]
            lo = await ac.post(
                "/api/v1/auth/logout",
                headers={"Authorization": f"Bearer {bystander_tok1}"},
                json={"refresh_token": bystander_rt1},
            )
            assert lo.status_code == 204
            me_after_lo = await ac.get(
                "/api/v1/users/me",
                headers={"Authorization": f"Bearer {bystander_tok1}"},
            )
            assert me_after_lo.status_code == 401

            s_a = await ac.post(
                "/api/v1/auth/login",
                json={"username": "bf_bystander", "password": "OtherPassword123!"},
            )
            s_b = await ac.post(
                "/api/v1/auth/login",
                json={"username": "bf_bystander", "password": "OtherPassword123!"},
            )
            tok_a = s_a.json()["access_token"]
            tok_b = s_b.json()["access_token"]

            rev = await ac.post(
                "/api/v1/auth/revoke",
                headers={"Authorization": f"Bearer {tok_a}"},
                json={"revoke_all": True},
            )
            assert rev.status_code == 200
            assert rev.json()["revoked"] >= 2

            # Both previously issued JWTs MUST die immediately BEFORE exp
            assert (
                await ac.get("/api/v1/users/me", headers={"Authorization": f"Bearer {tok_a}"})
            ).status_code == 401
            assert (
                await ac.get("/api/v1/users/me", headers={"Authorization": f"Bearer {tok_b}"})
            ).status_code == 401

            # Fresh login right after revoke_all MUST work cleanly
            s_c = await ac.post(
                "/api/v1/auth/login",
                json={"username": "bf_bystander", "password": "OtherPassword123!"},
            )
            assert s_c.status_code == 200
            assert (
                await ac.get(
                    "/api/v1/users/me",
                    headers={"Authorization": f"Bearer {s_c.json()['access_token']}"},
                )
            ).status_code == 200

            # 4. Google OAuth string "false" email_verified trap MUST be rejected (401)
            gs1 = await ac.get("/api/v1/auth/google/start")
            st1 = parse_qs(urlparse(gs1.headers["location"]).query)["state"][0]
            ck1 = gs1.cookies["wc_google_flow"]
            trap_res = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "c1", "state": st1},
                headers={"Cookie": f"wc_google_flow={ck1}"},
            )
            assert trap_res.status_code == 401
            _assert_error_envelope(trap_res, {"GOOGLE_CODE_INVALID"})

            # 5. Google OAuth id_token nonce mismatch MUST be rejected (401)
            import base64 as _b64

            userinfo_payload["email_verified"] = True
            bad_id_claims = _b64.urlsafe_b64encode(
                json.dumps({"sub": "google-sub-trap", "nonce": "wrong-nonce"}).encode()
            ).rstrip(b"=").decode()
            token_payload["id_token"] = f"eyJhbGciOiJSUzI1NiJ9.{bad_id_claims}.sig"

            gs2 = await ac.get("/api/v1/auth/google/start")
            st2 = parse_qs(urlparse(gs2.headers["location"]).query)["state"][0]
            ck2 = gs2.cookies["wc_google_flow"]
            nonce_res = await ac.post(
                "/api/v1/auth/google/exchange",
                json={"code": "c2", "state": st2},
                headers={"Cookie": f"wc_google_flow={ck2}"},
            )
            assert nonce_res.status_code == 401
            _assert_error_envelope(nonce_res, {"GOOGLE_CODE_INVALID"})
