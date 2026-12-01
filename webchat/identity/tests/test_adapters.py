"""Tests for Identity Hexagonal Ports & Adapters (IDN1, IDN2, DB & Client Adapter)."""

import uuid
from pathlib import Path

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

    async def create_user(self, username: str, password_hash: str) -> UserRecord:
        key = username.lower()
        if key in self._by_username:
            raise DomainError("USERNAME_TAKEN", "Username đã được sử dụng.", 409)
        user = UserRecord(id=str(uuid.uuid4()), username=key, password_hash=password_hash)
        self._by_id[user.id] = user
        self._by_username[key] = user
        return user

    async def get_by_username(self, username: str) -> UserRecord | None:
        return self._by_username.get(username.lower())

    async def get_by_id(self, user_id: str) -> UserRecord | None:
        return self._by_id.get(user_id)


async def test_idn1_and_idn2_use_cases_with_in_memory_adapter() -> None:
    settings = Settings(
        database_url="sqlite+aiosqlite:///:memory:",
        jwt_secret="unit-test-user-secret",
        service_jwt_secret="unit-test-service-secret",
    )
    repo = InMemoryUserRepository()
    hasher = Pbkdf2PasswordHasher()
    tokens = JwtTokenAdapter(settings)

    # IDN1: Register + Login
    register = RegisterUserUseCase(repo, hasher)
    created = await register.execute("Tuan_01", "secret1234")
    assert created.username == "tuan_01"

    login = LoginUserUseCase(repo, hasher, tokens)
    session = await login.execute("tuan_01", "secret1234")
    assert session.token_type == "Bearer"
    assert session.user.id == created.id

    # IDN2: GetCurrentUser, LookupUserByUsername, InternalGetUser
    me = await GetCurrentUserUseCase(repo, tokens).execute(session.access_token)
    assert me.id == created.id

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

        with pytest.raises(DomainError) as conflict:
            await adapter.create_user("adapter_user", hasher.hash_password("example123"))
        assert conflict.value.code == "USERNAME_TAKEN"
        assert conflict.value.status_code == 409

    await engine.dispose()


async def test_client_adapter_plugs_into_identity_http_adapter(tmp_path: Path) -> None:
    db_path = tmp_path / "client_adapter.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path.as_posix()}",
        jwt_secret="client-adapter-user-secret",
        service_jwt_secret="client-adapter-service-secret",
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

            created = await adapter.register("Client_User", "password123")
            assert created.username == "client_user"

            auth = await adapter.login("client_user", "password123")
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
