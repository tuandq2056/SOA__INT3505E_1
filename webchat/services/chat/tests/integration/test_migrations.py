import asyncio
import os
import sys
from uuid import uuid4

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.engine import make_url


async def upgrade_to_head():
    process = await asyncio.create_subprocess_exec(sys.executable, "-m", "alembic", "upgrade", "head")
    assert await process.wait() == 0


@pytest.mark.asyncio
async def test_upgrade_adopts_existing_data_and_matches_models(monkeypatch):
    url = os.environ["DATABASE_URL"]
    database = "chat_migration_test_" + uuid4().hex
    admin = await asyncpg.connect(url)
    try:
        await admin.execute(f'CREATE DATABASE "{database}"')
        try:
            test_url = make_url(url).set(database=database).render_as_string(hide_password=False)
            monkeypatch.setenv("DATABASE_URL", test_url)
            config = Config("alembic.ini")
            await asyncio.to_thread(command.upgrade, config, "0001_chat_baseline")
            db = await asyncpg.connect(test_url)
            try:
                # Reproduce the state left by the pre-Alembic installer.
                room = uuid4()
                await db.execute("INSERT INTO chat.conversation_counter VALUES ($1, 7)", room)
                pending, interrupted, bound, sender = uuid4(), uuid4(), uuid4(), uuid4()
                await db.executemany("""INSERT INTO chat.attachments
                    (id, conversation_id, uploader_id, object_key, kind, file_name, media_type, byte_size)
                    VALUES ($1,$2,$3,$4,'file','f','text/plain',1)""",
                    [(item, room, sender, str(item)) for item in (pending, interrupted, bound)])
                await db.execute("UPDATE chat.attachments SET expires_at='-infinity' WHERE id=$1", interrupted)
                await db.execute("""INSERT INTO chat.messages
                    (id, conversation_id, seq, sender_id, sender_username, client_message_id, content, attachment_id)
                    VALUES ($1,$2,7,$3,'sender',$4,'{}',$5)""", uuid4(), room, sender, uuid4(), bound)
                await db.execute("DROP TABLE chat.alembic_version")
                await asyncio.gather(upgrade_to_head(), upgrade_to_head())
                seq = await db.fetchval("SELECT last_seq FROM chat.conversation_counter WHERE conversation_id=$1", room)
                assert seq == 7
                assert await db.fetchval("SELECT upload_complete AND isfinite(expires_at) FROM chat.attachments WHERE id=$1", pending)
                assert not await db.fetchval("SELECT upload_complete FROM chat.attachments WHERE id=$1", interrupted)
                assert await db.fetchval("SELECT upload_complete AND expires_at='infinity' FROM chat.attachments WHERE id=$1", bound)
                head = ScriptDirectory.from_config(config).get_current_head()
                assert await db.fetchval("SELECT version_num FROM chat.alembic_version") == head
                await asyncio.to_thread(command.check, config)
                await asyncio.to_thread(command.downgrade, config, "base")
                assert await db.fetchval("SELECT to_regclass('chat.messages')") is None
            finally:
                await db.close()
        finally:
            await admin.execute(f'DROP DATABASE "{database}"')
    finally:
        await admin.close()
