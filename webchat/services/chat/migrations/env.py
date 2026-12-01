import asyncio
import os

from alembic import context
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from app.models import Base


def include_name(name, type_, parent_names):
    return type_ != "schema" or name == "chat"


options = {
    "target_metadata": Base.metadata,
    "include_schemas": True,
    "include_name": include_name,
    "version_table_schema": "chat",
}


def run_migrations(connection):
    # Serialize migration jobs before Alembic reads or creates the version table.
    connection.execute(text("SELECT pg_advisory_xact_lock(3505, 1)"))
    connection.execute(text("CREATE SCHEMA IF NOT EXISTS chat"))
    context.configure(connection=connection, **options)
    context.run_migrations()


async def run_online():
    url = make_url(os.environ["DATABASE_URL"]).set(drivername="postgresql+asyncpg")
    # PostgreSQL's default "$user" search path resolves to chat for the Compose role.
    # Keep reflection schema-qualified even when the role and schema share a name.
    engine = create_async_engine(url, connect_args={"server_settings": {"search_path": "pg_catalog"}})
    try:
        async with engine.begin() as connection:
            await connection.run_sync(run_migrations)
    finally:
        await engine.dispose()


if context.is_offline_mode():
    context.configure(dialect_name="postgresql", literal_binds=True, **options)
    with context.begin_transaction():
        context.execute("CREATE SCHEMA IF NOT EXISTS chat")
        context.run_migrations()
else:
    asyncio.run(run_online())
