"""SQLAlchemy PostgreSQL/SQLite outbound adapter for UserRepositoryPort."""

import uuid

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.models import DomainError, UserRecord
from app.models import UserModel


class PostgresUserRepository:
    """Outbound persistence adapter backed by SQLAlchemy async sessions (identity-db)."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create_user(self, username: str, password_hash: str) -> UserRecord:
        user = UserModel(
            id=str(uuid.uuid4()),
            username=username,
            password_hash=password_hash,
        )
        self._session.add(user)
        try:
            await self._session.commit()
        except IntegrityError as exc:
            await self._session.rollback()
            raise DomainError(
                code="USERNAME_TAKEN",
                message="Username đã được sử dụng.",
                status_code=409,
            ) from exc
        return UserRecord(id=user.id, username=user.username, password_hash=user.password_hash)

    async def get_by_username(self, username: str) -> UserRecord | None:
        stmt = select(UserModel).where(UserModel.username == username.lower())
        result = await self._session.execute(stmt)
        row = result.scalar_one_or_none()
        if row is None:
            return None
        return UserRecord(id=row.id, username=row.username, password_hash=row.password_hash)

    async def get_by_id(self, user_id: str) -> UserRecord | None:
        stmt = select(UserModel).where(UserModel.id == user_id)
        result = await self._session.execute(stmt)
        row = result.scalar_one_or_none()
        if row is None:
            return None
        return UserRecord(id=row.id, username=row.username, password_hash=row.password_hash)
