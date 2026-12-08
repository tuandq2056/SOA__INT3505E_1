"""SQLAlchemy PostgreSQL/SQLite outbound adapter for UserRepositoryPort."""

import json
import uuid
from datetime import UTC, datetime

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.models import (
    DomainError,
    OAuthFlowRecord,
    OutboxEventRecord,
    RefreshTokenRecord,
    UserRecord,
)
from app.models import (
    IdentityOutboxModel,
    OAuthFlowModel,
    OAuthIdentityModel,
    RefreshTokenModel,
    UserModel,
)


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


def _to_user_record(row: UserModel) -> UserRecord:
    return UserRecord(
        id=row.id,
        username=row.username,
        password_hash=row.password_hash,
        display_name=row.display_name or row.username,
        created_at=_utc(row.created_at),
    )


class PostgresUserRepository:
    """Outbound persistence adapter backed by SQLAlchemy async sessions (identity-db)."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create_user(
        self,
        username: str,
        password_hash: str,
        display_name: str | None = None,
    ) -> UserRecord:
        user_id = str(uuid.uuid4())
        resolved_display_name = display_name or username
        user = UserModel(
            id=user_id,
            username=username,
            display_name=resolved_display_name,
            password_hash=password_hash,
        )
        outbox = IdentityOutboxModel(
            id=str(uuid.uuid4()),
            event_type="identity.user.created",
            aggregate_id=user_id,
            payload_json=json.dumps(
                {"id": user_id, "username": username, "display_name": resolved_display_name}
            ),
        )
        self._session.add(user)
        self._session.add(outbox)
        try:
            await self._session.commit()
        except IntegrityError as exc:
            await self._session.rollback()
            raise DomainError(
                code="USERNAME_TAKEN",
                message="Username đã được sử dụng.",
                status_code=409,
            ) from exc
        return _to_user_record(user)

    async def get_by_username(self, username: str) -> UserRecord | None:
        if "\x00" in username:
            return None
        stmt = select(UserModel).where(UserModel.username == username.lower())
        result = await self._session.execute(stmt)
        row = result.scalar_one_or_none()
        return _to_user_record(row) if row is not None else None

    async def get_by_id(self, user_id: str) -> UserRecord | None:
        if "\x00" in user_id:
            return None
        stmt = select(UserModel).where(UserModel.id == user_id)
        result = await self._session.execute(stmt)
        row = result.scalar_one_or_none()
        return _to_user_record(row) if row is not None else None

    async def update_display_name(
        self, user_id: str, display_name: str
    ) -> UserRecord | None:
        if "\x00" in user_id:
            return None
        stmt = select(UserModel).where(UserModel.id == user_id)
        result = await self._session.execute(stmt)
        row = result.scalar_one_or_none()
        if row is None:
            return None
        row.display_name = display_name
        await self._session.commit()
        return _to_user_record(row)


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
        revoked_count = int(result.rowcount or 0)
        if revoked_count > 0:
            payload = {"scope": "family", "family_id": family_id, "revoked": revoked_count}
            self._session.add(
                IdentityOutboxModel(
                    id=str(uuid.uuid4()),
                    event_type="identity.session.revoked",
                    aggregate_id=family_id,
                    payload_json=json.dumps(payload),
                )
            )
        await self._session.commit()
        return revoked_count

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
        revoked_count = int(result.rowcount or 0)
        if revoked_count > 0:
            payload = {"scope": "user", "user_id": user_id, "revoked": revoked_count}
            self._session.add(
                IdentityOutboxModel(
                    id=str(uuid.uuid4()),
                    event_type="identity.session.revoked",
                    aggregate_id=user_id,
                    payload_json=json.dumps(payload),
                )
            )
        await self._session.commit()
        return revoked_count


class PostgresOutboxRepository:
    """Outbound persistence adapter for querying and acknowledging Identity outbox events."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def fetch_unpublished(self, limit: int = 100) -> list[OutboxEventRecord]:
        stmt = (
            select(IdentityOutboxModel)
            .where(IdentityOutboxModel.published_at.is_(None))
            .order_by(IdentityOutboxModel.created_at.asc())
            .limit(limit)
        )
        rows = (await self._session.execute(stmt)).scalars().all()
        return [
            OutboxEventRecord(
                id=row.id,
                event_type=row.event_type,
                aggregate_id=row.aggregate_id,
                payload_json=row.payload_json,
                created_at=_utc(row.created_at),  # type: ignore[arg-type]
                published_at=_utc(row.published_at),
            )
            for row in rows
        ]

    async def mark_published(self, event_ids: list[str], published_at: datetime) -> int:
        if not event_ids:
            return 0
        stmt = (
            update(IdentityOutboxModel)
            .where(
                IdentityOutboxModel.id.in_(event_ids),
                IdentityOutboxModel.published_at.is_(None),
            )
            .values(published_at=_utc(published_at))
        )
        result = await self._session.execute(stmt)
        await self._session.commit()
        return int(result.rowcount or 0)


class PostgresOAuthFlowRepository:
    """Outbound persistence adapter for single-use OAuth state and PKCE verifier."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create_flow(
        self,
        state_hash: str,
        code_verifier: str,
        nonce: str,
        expires_at: datetime,
    ) -> OAuthFlowRecord:
        row = OAuthFlowModel(
            id=str(uuid.uuid4()),
            state_hash=state_hash,
            code_verifier=code_verifier,
            nonce=nonce,
            expires_at=_utc(expires_at),
        )
        self._session.add(row)
        await self._session.commit()
        return OAuthFlowRecord(
            id=row.id,
            state_hash=row.state_hash,
            code_verifier=row.code_verifier,
            nonce=row.nonce,
            expires_at=_utc(row.expires_at),  # type: ignore[arg-type]
            consumed_at=None,
        )

    async def consume_flow(self, state_hash: str, now: datetime) -> OAuthFlowRecord | None:
        utc_now = _utc(now)
        stmt = (
            update(OAuthFlowModel)
            .where(
                OAuthFlowModel.state_hash == state_hash,
                OAuthFlowModel.consumed_at.is_(None),
            )
            .values(consumed_at=utc_now)
        )
        result = await self._session.execute(stmt)
        if result.rowcount != 1:
            await self._session.rollback()
            return None
        row = (
            await self._session.execute(
                select(OAuthFlowModel).where(OAuthFlowModel.state_hash == state_hash)
            )
        ).scalar_one()
        await self._session.commit()
        return OAuthFlowRecord(
            id=row.id,
            state_hash=row.state_hash,
            code_verifier=row.code_verifier,
            nonce=row.nonce,
            expires_at=_utc(row.expires_at),  # type: ignore[arg-type]
            consumed_at=_utc(row.consumed_at),
        )


class PostgresOAuthIdentityRepository:
    """Outbound persistence adapter linking external OAuth accounts to users."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def get_user_by_provider(
        self, provider: str, provider_user_id: str
    ) -> UserRecord | None:
        stmt = (
            select(UserModel)
            .join(OAuthIdentityModel, OAuthIdentityModel.user_id == UserModel.id)
            .where(
                OAuthIdentityModel.provider == provider,
                OAuthIdentityModel.provider_user_id == provider_user_id,
            )
        )
        row = (await self._session.execute(stmt)).scalar_one_or_none()
        return _to_user_record(row) if row is not None else None

    async def create_user_with_oauth(
        self,
        provider: str,
        provider_user_id: str,
        email: str,
        username: str,
        display_name: str | None = None,
    ) -> UserRecord:
        user_id = str(uuid.uuid4())
        resolved_display_name = display_name or username
        user = UserModel(
            id=user_id,
            username=username,
            display_name=resolved_display_name,
            password_hash="!oauth_only",
        )
        link = OAuthIdentityModel(
            id=str(uuid.uuid4()),
            provider=provider,
            provider_user_id=provider_user_id,
            user_id=user_id,
            email=email,
        )
        outbox = IdentityOutboxModel(
            id=str(uuid.uuid4()),
            event_type="identity.user.created",
            aggregate_id=user_id,
            payload_json=json.dumps(
                {"id": user_id, "username": username, "display_name": resolved_display_name}
            ),
        )
        self._session.add(user)
        try:
            # Flush the parent user first so PostgreSQL sees users.id before oauth_identities.
            await self._session.flush()
            self._session.add(link)
            self._session.add(outbox)
            await self._session.commit()
        except IntegrityError as exc:
            await self._session.rollback()
            existing = await self.get_user_by_provider(provider, provider_user_id)
            if existing is not None:
                return existing
            raise DomainError(
                code="USERNAME_TAKEN",
                message="Username đã được sử dụng.",
                status_code=409,
            ) from exc
        return _to_user_record(user)
