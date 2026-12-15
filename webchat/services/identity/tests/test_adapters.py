"""Tests for Identity Hexagonal Ports & Adapters (IDN1, IDN2, DB & Client Adapter)."""

import uuid
from pathlib import Path
from secrets import token_hex

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.adapters.client import IdentityClientAdapter, IdentityClientError
from app.adapters.outbound.postgres_repository import PostgresUserRepository
from app.adapters.outbound.security_adapter import JwtTokenAdapter, Pbkdf2PasswordHasher
from app.application.use_cases import (
    GetCurrentUserUseCase,
    InternalGetUserUseCase,
    LoginUserUseCase,
    LookupUserByUsernameUseCase,
    RegisterUserUseCase,
    UpdateProfileUseCase,
)
from app.config import Settings
from app.db import Base
from app.domain.models import DomainError, UserRecord
from app.main import create_app


class InMemoryUserRepository:
    """Fake outbound repository adapter used to verify use cases without a DB."""

    def __init__(self) -> None:
        self._by_id: dict[str, UserRecord] = {}
        self._by_username: dict[str, UserRecord] = {}

    async def create_user(
        self, username: str, password_hash: str, display_name: str | None = None
    ) -> UserRecord:
        key = username.lower()
        if key in self._by_username:
            raise DomainError("USERNAME_TAKEN", "Username đã được sử dụng.", 409)
        user = UserRecord(
            id=str(uuid.uuid4()),
            username=key,
            password_hash=password_hash,
            display_name=display_name or key,
        )
        self._by_id[user.id] = user
        self._by_username[key] = user
        return user

    async def get_by_username(self, username: str) -> UserRecord | None:
        return self._by_username.get(username.lower())

    async def get_by_id(self, user_id: str) -> UserRecord | None:
        return self._by_id.get(user_id)

    async def update_display_name(
        self, user_id: str, display_name: str
    ) -> UserRecord | None:
        existing = self._by_id.get(user_id)
        if existing is None:
            return None
        updated = UserRecord(
            id=existing.id,
            username=existing.username,
            password_hash=existing.password_hash,
            display_name=display_name,
            created_at=existing.created_at,
        )
        self._by_id[user_id] = updated
        self._by_username[existing.username] = updated
        return updated


async def test_idn1_and_idn2_use_cases_with_in_memory_adapter() -> None:
    settings = Settings(
        database_url="sqlite+aiosqlite:///:memory:",
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
    )
    repo = InMemoryUserRepository()
    hasher = Pbkdf2PasswordHasher()
    tokens = JwtTokenAdapter(settings)

    # IDN1: Register + Login
    register = RegisterUserUseCase(repo, hasher)
    created = await register.execute("Tuan_01", "Secret1234!", display_name="Tuấn Nguyễn")
    assert created.username == "tuan_01"
    assert created.display_name == "Tuấn Nguyễn"

    login = LoginUserUseCase(repo, hasher, tokens)
    session = await login.execute("tuan_01", "Secret1234!")
    assert session.token_type == "Bearer"
    assert session.user.id == created.id

    # IDN2: GetCurrentUser, UpdateProfileUseCase, LookupUserByUsername, InternalGetUser
    me = await GetCurrentUserUseCase(repo, tokens).execute(session.access_token)
    assert me.id == created.id

    updated = await UpdateProfileUseCase(repo).execute(created.id, "  Anh Tuấn  ")
    assert updated.display_name == "Anh Tuấn"
    with pytest.raises(DomainError) as missing_user:
        await UpdateProfileUseCase(repo).execute("non-existent-id", "Valid")
    assert missing_user.value.code == "UNAUTHENTICATED"

    found = await LookupUserByUsernameUseCase(repo).execute("TUAN_01")
    assert found.id == created.id

    internal = await InternalGetUserUseCase(repo).execute(created.id)
    assert internal.username == "tuan_01"


async def test_postgres_repository_adapter_crud_and_collision(tmp_path: Path) -> None:
    db_path = tmp_path / "repo_adapter.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    hasher = Pbkdf2PasswordHasher()

    async with session_factory() as db:
        adapter = PostgresUserRepository(db)
        user = await adapter.create_user("adapter_user", hasher.hash_password("example123"))
        assert (await adapter.get_by_username("ADAPTER_USER")) == user
        assert (await adapter.get_by_id(user.id)) == user
        assert (await adapter.get_by_username("bad\x00user")) is None
        assert (await adapter.get_by_id("bad\x00id")) is None
        assert (await adapter.update_display_name("bad\x00id", "Name")) is None
        assert (await adapter.update_display_name(str(uuid.uuid4()), "Name")) is None
        updated = await adapter.update_display_name(user.id, "Adapter Display")
        assert updated is not None and updated.display_name == "Adapter Display"

        with pytest.raises(DomainError) as conflict:
            await adapter.create_user("adapter_user", hasher.hash_password("example123"))
        assert conflict.value.code == "USERNAME_TAKEN"
        assert conflict.value.status_code == 409

    await engine.dispose()


async def test_client_adapter_plugs_into_identity_http_adapter(tmp_path: Path) -> None:
    db_path = tmp_path / "client_adapter.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path.as_posix()}",
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
        auto_create_tables=False,
    )
    engine = create_async_engine(settings.database_url, future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await engine.dispose()

    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://identity") as http:
            adapter = IdentityClientAdapter(
                http=http,
                service_jwt_secret=settings.service_jwt_secret,
            )

            created = await adapter.register("Client_User", "Password123!")
            assert created.username == "client_user"

            auth = await adapter.login("client_user", "Password123!")
            assert auth.user == created

            me = await adapter.get_me(auth.access_token)
            assert me == created

            looked_up = await adapter.lookup_by_username(auth.access_token, "CLIENT_USER")
            assert looked_up == created

            internal = await adapter.internal_get_user(created.id)
            assert internal == created

            missing = await adapter.internal_get_user(str(uuid.uuid4()))
            assert missing is None

            with pytest.raises(IdentityClientError) as bad_login:
                await adapter.login("client_user", "wrong-pass")
            assert bad_login.value.status_code == 401
            assert bad_login.value.code == "INVALID_CREDENTIALS"


async def test_postgres_refresh_token_repository_rotation_and_revocation(tmp_path: Path) -> None:
    from datetime import UTC, datetime, timedelta

    from app.adapters.outbound.postgres_repository import PostgresRefreshTokenRepository

    db_path = tmp_path / "refresh_adapter.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    hasher = Pbkdf2PasswordHasher()
    now = datetime.now(UTC)

    async with session_factory() as db:
        users = PostgresUserRepository(db)
        refresh_repo = PostgresRefreshTokenRepository(db)
        user = await users.create_user("rt_adapter", hasher.hash_password("example123"))

        rec1 = await refresh_repo.create_token(
            user_id=user.id,
            family_id="fam-1",
            token_hash="a" * 64,
            expires_at=now + timedelta(days=7),
        )
        assert (await refresh_repo.get_by_hash("a" * 64)) is not None

        rec2 = await refresh_repo.rotate_token(
            old_token_id=rec1.id,
            user_id=user.id,
            family_id="fam-1",
            new_token_hash="b" * 64,
            new_expires_at=now + timedelta(days=7),
            now=now,
        )
        assert rec2 is not None
        assert rec2.family_id == "fam-1"

        # Second rotation attempt of old_token_id must return None (atomic guard)
        second_attempt = await refresh_repo.rotate_token(
            old_token_id=rec1.id,
            user_id=user.id,
            family_id="fam-1",
            new_token_hash="c" * 64,
            new_expires_at=now + timedelta(days=7),
            now=now,
        )
        assert second_attempt is None

        revoked = await refresh_repo.revoke_family("fam-1", now)
        assert revoked == 1

    await engine.dispose()


def test_create_engine_applies_postgres_pool_tuning(monkeypatch: pytest.MonkeyPatch) -> None:
    from app import db as db_mod

    captured: list[tuple[str, dict]] = []

    def fake_create_async_engine(url: str, **kwargs):
        captured.append((url, kwargs))
        return object()

    monkeypatch.setattr(db_mod, "create_async_engine", fake_create_async_engine)

    db_mod.create_engine_and_sessionmaker("sqlite+aiosqlite:///:memory:")
    assert captured[-1][1] == {"future": True}

    db_mod.create_engine_and_sessionmaker(
        "postgresql+asyncpg://u:p@identity-db:5432/identity",
        pool_size=12,
        max_overflow=24,
        pool_recycle=900,
        command_timeout=7,
    )
    assert captured[-1][1] == {
        "future": True,
        "pool_pre_ping": True,
        "pool_size": 12,
        "max_overflow": 24,
        "pool_recycle": 900,
        "connect_args": {"command_timeout": 7},
    }


async def test_transactional_outbox_records_and_dispatches_events(tmp_path: Path) -> None:
    import json
    from datetime import UTC, datetime, timedelta

    from app.adapters.outbound.postgres_repository import (
        PostgresOutboxRepository,
        PostgresRefreshTokenRepository,
    )
    from app.application.use_cases import DispatchOutboxUseCase

    class FakeBroker:
        def __init__(self) -> None:
            self.messages: list[tuple[str, str]] = []

        async def publish(self, channel: str, message: str) -> None:
            self.messages.append((channel, message))

        async def close(self) -> None:
            return None

    db_path = tmp_path / "outbox_adapter.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_path.as_posix()}", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    hasher = Pbkdf2PasswordHasher()
    broker = FakeBroker()

    async with session_factory() as db:
        users = PostgresUserRepository(db)
        refresh_repo = PostgresRefreshTokenRepository(db)
        outbox_repo = PostgresOutboxRepository(db)

        user = await users.create_user("outbox_user", hasher.hash_password("example123"))
        await refresh_repo.create_token(
            user_id=user.id,
            family_id="fam-outbox",
            token_hash="d" * 64,
            expires_at=datetime.now(UTC) + timedelta(days=1),
        )
        await refresh_repo.revoke_family("fam-outbox", datetime.now(UTC))

        dispatched = await DispatchOutboxUseCase(outbox_repo=outbox_repo, broker=broker).execute()
        assert dispatched == 2
        assert len(broker.messages) == 2

        types = [json.loads(msg)["type"] for _, msg in broker.messages]
        assert types == ["identity.user.created", "identity.session.revoked"]
        assert broker.messages[0][0] == "webchat:identity:events"

        # Subsequent dispatch sees zero unpublished events
        assert await DispatchOutboxUseCase(outbox_repo=outbox_repo, broker=broker).execute() == 0

    await engine.dispose()



