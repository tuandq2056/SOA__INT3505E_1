#!/usr/bin/env python3
"""Idempotent seed script for Identity service demo accounts (Week 13)."""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

from sqlalchemy import select

# Allow running directly via `python scripts/seed.py` from webchat/identity
SERVICE_ROOT = Path(__file__).resolve().parent.parent
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from app.config import get_settings  # noqa: E402
from app.db import Base, create_engine_and_sessionmaker  # noqa: E402
from app.domain.security import hash_password  # noqa: E402
from app.models import UserModel  # noqa: E402

DEMO_ACCOUNTS: tuple[tuple[str, str], ...] = (
    ("a1000000-0000-4000-8000-000000000001", "long"),
    ("a1000000-0000-4000-8000-000000000002", "lam"),
    ("a1000000-0000-4000-8000-000000000003", "nghia"),
    ("a1000000-0000-4000-8000-000000000004", "tuan"),
)


async def seed_demo_users() -> tuple[int, int]:
    settings = get_settings()
    demo_password = os.getenv("IDENTITY_SEED_PASSWORD", "example123")
    engine, session_factory = create_engine_and_sessionmaker(settings.database_url)

    created = 0
    skipped = 0
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

        async with session_factory() as session:
            for user_id, username in DEMO_ACCOUNTS:
                existing = (
                    await session.execute(
                        select(UserModel).where(UserModel.username == username)
                    )
                ).scalar_one_or_none()
                if existing is not None:
                    skipped += 1
                    continue
                session.add(
                    UserModel(
                        id=user_id,
                        username=username,
                        password_hash=hash_password(demo_password),
                    )
                )
                created += 1
            await session.commit()
    finally:
        await engine.dispose()

    return created, skipped


def main() -> int:
    created, skipped = asyncio.run(seed_demo_users())
    print(f"Identity seed complete: created={created}, skipped={skipped}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
