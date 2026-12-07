import os
from unittest.mock import AsyncMock, Mock, patch
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest
from minio.error import S3Error

from app.domain import ChatError, Send
from app.main import create_app
from app.media import Objects, expire_attachments
from app.postgres import Postgres
from app.security import Tokens
from tests.helpers import identity, send_frame


@pytest.mark.asyncio
async def test_expiry_removes_only_unbound_objects_and_retries_minio_failure():
    objects = Objects()
    room, user = uuid4(), uuid4()
    expired, fresh, bound = uuid4(), uuid4(), uuid4()
    db = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        async with db.transaction():
            for item in (expired, fresh, bound):
                key = f"{room}/{item}"
                objects.put(key, b"x", "application/octet-stream")
                await db.execute("""INSERT INTO chat.attachments
                    (id, conversation_id, uploader_id, object_key, kind, file_name, media_type, byte_size)
                    VALUES ($1,$2,$3,$4,'file','x','application/octet-stream',1)""", item, room, user, key)
            await db.execute("INSERT INTO chat.conversation_counter VALUES ($1, 1)", room)
            await db.execute("""INSERT INTO chat.messages
                (id, conversation_id, seq, sender_id, sender_username, client_message_id, content, attachment_id)
                VALUES ($1,$2,1,$3,'sender',$4,'{}',$5)""", uuid4(), room, user, uuid4(), bound)
            await db.execute("UPDATE chat.attachments SET expires_at=now() WHERE id=ANY($1::uuid[])", [expired, bound])
            with patch.object(objects, "remove", side_effect=OSError("MinIO unavailable")), pytest.raises(OSError):
                await expire_attachments(db, objects)
            assert await db.fetchval("SELECT id FROM chat.attachments WHERE id=$1", expired) == expired
            assert objects.get(f"{room}/{expired}") == b"x"
            await expire_attachments(db, objects)
            assert await db.fetchval("SELECT id FROM chat.attachments WHERE id=$1", expired) is None
            with pytest.raises(S3Error) as missing:
                objects.get(f"{room}/{expired}")
            assert missing.value.code == "NoSuchKey"
            for item in (fresh, bound):
                assert await db.fetchval("SELECT id FROM chat.attachments WHERE id=$1", item) == item
                assert objects.get(f"{room}/{item}") == b"x"
    finally:
        await db.close()


@pytest.mark.asyncio
async def test_interrupted_upload_cannot_be_downloaded_or_bound():
    room, (user_id, token) = uuid4(), identity()
    path = f"/api/v1/conversations/{room}/attachments"
    app = create_app()
    app.state.tokens = Tokens()
    app.state.permissions = AsyncMock()
    app.state.objects = Mock()
    app.state.objects.put.side_effect = OSError("MinIO unavailable")
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1, max_size=2) as pool:
        app.state.store = Postgres(pool)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://chat",
                                     headers={"Authorization": "Bearer " + token}) as http:
            response = await http.post(path, data={"kind": "file"}, files={"file": ("f", b"x")})
            assert response.status_code == 503 and response.json()["error"]["code"] == "CHAT_UNAVAILABLE"
            item = await pool.fetchrow("""SELECT id, upload_complete FROM chat.attachments
                                          WHERE conversation_id=$1 AND uploader_id=$2""", room, UUID(user_id))
            assert item is not None and not item["upload_complete"]
            download = await http.get(f"{path}/{item['id']}/content")
            assert download.status_code == 404 and download.json()["error"]["code"] == "ATTACHMENT_NOT_FOUND"
            app.state.objects.get.assert_not_called()
            command = Send(**send_frame(room, content={"type": "file", "attachment_id": str(item["id"])}))
            with pytest.raises(ChatError) as error:
                await app.state.store.save(app.state.tokens.authenticate(token), command)
            assert error.value.code == "ATTACHMENT_NOT_FOUND"
