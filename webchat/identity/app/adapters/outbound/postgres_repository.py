"""SQLAlchemy PostgreSQL/SQLite outbound adapter for UserRepositoryPort."""

import uuid
from datetime import UTC, datetime

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.models import DomainError, RefreshTokenRecord, UserRecord
from app.models import RefreshTokenModel, UserModel


def _utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def _to_refresh_record(row: RefreshTokenModel) -> RefreshTokenRecord:
    return RefreshTokenRecord(
        id=row.id,
        user_id=row.user_id,
        family_id=row.family_id,
        token_hash=row.token_hash,
        expires_at=_utc(row.expires_at),  # type: ignore[arg-type]
        revoked_at=_utc(row.revoked_at),
        replaced_by_id=row.replaced_by_id,
    )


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


class PostgresRefreshTokenRepository:
    """Outbound persistence adapter for hashed refresh tokens, atomic rotation, and revocation."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create_token(
        self,
        user_id: str,
        family_id: str,
        token_hash: str,
        expires_at: datetime,
    ) -> RefreshTokenRecord:
        row = RefreshTokenModel(
            id=str(uuid.uuid4()),
            user_id=user_id,
            family_id=family_id,
            token_hash=token_hash,
            expires_at=_utc(expires_at),
        )
        self._session.add(row)
        await self._session.commit()
        return _to_refresh_record(row)

    async def get_by_hash(self, token_hash: str) -> RefreshTokenRecord | None:
        stmt = select(RefreshTokenModel).where(RefreshTokenModel.token_hash == token_hash)
        result = await self._session.execute(stmt)
        row = result.scalar_one_or_none()
        return _to_refresh_record(row) if row is not None else None

    async def rotate_token(
        self,
        old_token_id: str,
        user_id: str,
        family_id: str,
        new_token_hash: str,
        new_expires_at: datetime,
        now: datetime,
    ) -> RefreshTokenRecord | None:
        new_id = str(uuid.uuid4())
        stmt = (
            update(RefreshTokenModel)
            .where(
                RefreshTokenModel.id == old_token_id,
                RefreshTokenModel.revoked_at.is_(None),
            )
            .values(revoked_at=_utc(now), replaced_by_id=new_id)
        )
        result = await self._session.execute(stmt)
        if result.rowcount != 1:
            await self._session.rollback()
            return None

        new_row = RefreshTokenModel(
            id=new_id,
            user_id=user_id,
            family_id=family_id,
            token_hash=new_token_hash,
            expires_at=_utc(new_expires_at),
            created_at=_utc(now),
        )
        self._session.add(new_row)
        await self._session.commit()
        return _to_refresh_record(new_row)

    async def revoke_family(self, family_id: str, revoked_at: datetime) -> int:
        stmt = (
            update(RefreshTokenModel)
            .where(
                RefreshTokenModel.family_id == family_id,
                RefreshTokenModel.revoked_at.is_(None),
            )
            .values(revoked_at=_utc(revoked_at))
        )
        result = await self._session.execute(stmt)
        await self._session.commit()
        return int(result.rowcount or 0)

    async def revoke_all_for_user(self, user_id: str, revoked_at: datetime) -> int:
        stmt = (
            update(RefreshTokenModel)
            .where(
                RefreshTokenModel.user_id == user_id,
                RefreshTokenModel.revoked_at.is_(None),
            )
            .values(revoked_at=_utc(revoked_at))
        )
        result = await self._session.execute(stmt)
        await self._session.commit()
        return int(result.rowcount or 0)
