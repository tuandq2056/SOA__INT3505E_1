import asyncio
import os
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import asyncpg
import pytest

from app.domain import ChatError
from app.postgres import Postgres
from app.summary import summarize_sources
from app.transcription import VoiceTranscriber


@pytest.mark.asyncio
async def test_summary_selects_newest_unread_texts_in_order_and_preserves_marker():
    room, reader, sender = uuid4(), uuid4(), uuid4()
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1) as pool:
        store = Postgres(pool)
        await pool.execute("INSERT INTO chat.conversation_counter VALUES ($1, 108)", room)
        await pool.execute("""
            INSERT INTO chat.messages (id, conversation_id, seq, sender_id, sender_username, client_message_id, content)
            SELECT gen_random_uuid(), $1, seq, CASE WHEN seq = 107 THEN $2::uuid ELSE $3::uuid END,
                   'sender', gen_random_uuid(), json_build_object(
                       'type', CASE seq WHEN 105 THEN 'file' WHEN 106 THEN 'audio' ELSE 'text' END, 'text', seq::text)
            FROM generate_series(1, 108) AS seq
        """, room, reader, sender)
        before = await store.advance_read_state(room, reader, 2)
        state, messages = await store.unread_summary_source(room, reader)
        assert state == {**before, "source_total": 103}
        assert before == {"last_read_seq": 2, "latest_seq": 108, "unread_text_count": 103}
        assert [message["seq"] for message in messages] == [*range(6, 105), 108]
        assert messages[-1]["username"] == "sender" and messages[-1]["text"] == "108"
        assert messages[-1]["sent_at"].endswith("Z")
        assert await store.read_state(room, reader) == before

        visit = uuid4()
        opened, duplicate = await asyncio.gather(*(store.open_conversation(room, reader, visit) for _ in range(2)))
        assert opened == duplicate == {"last_read_seq": 108, "latest_seq": 108, "unread_text_count": 0,
                                       "opened_unread_count": 103}
        async with pool.acquire() as db, db.transaction():
            await db.execute("UPDATE chat.conversation_counter SET last_seq=109 WHERE conversation_id=$1", room)
            await db.execute("""INSERT INTO chat.messages
                (id, conversation_id, seq, sender_id, sender_username, client_message_id, content)
                VALUES (gen_random_uuid(), $1, 109, $2, 'sender', gen_random_uuid(), '{"type":"text","text":"new"}')
                """, room, sender)
        retry = await store.open_conversation(room, reader, visit)
        assert retry["last_read_seq"] == 108 and retry["unread_text_count"] == 1
        assert retry["opened_unread_count"] == 103
        second_visit = uuid4()
        assert (await store.open_conversation(room, reader, second_visit))["opened_unread_count"] == 1
        assert (await store.unread_summary_source(room, reader, visit)) == (state, messages)
        assert [item["seq"] for item in (await store.unread_summary_source(room, reader))[1]] == [109]
        assert (await store.open_conversation(room, reader, uuid4()))["opened_unread_count"] == 0
        assert (await store.unread_summary_source(room, reader))[1] == []
        with pytest.raises(ChatError):
            await store.unread_summary_source(room, sender, visit)


@pytest.mark.asyncio
async def test_range_uses_send_time_and_limit_including_own_read_texts():
    room, user = uuid4(), uuid4()
    start = datetime.fromisoformat("2026-12-07T00:00:00+07:00")
    end = start + timedelta(days=1)
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1) as pool:
        await pool.execute("INSERT INTO chat.conversation_counter VALUES ($1, 154)", room)
        # Seq 2..151 are eligible, including seq 2 at the start and seq 151 just before the end.
        await pool.execute("""
            INSERT INTO chat.messages (id, conversation_id, seq, sender_id, sender_username,
                                       client_message_id, content, created_at)
            SELECT gen_random_uuid(), $1, seq, $2, 'reader', gen_random_uuid(),
                   json_build_object('type', CASE seq WHEN 153 THEN 'file' WHEN 154 THEN 'audio' ELSE 'text' END,
                                     'text', seq::text),
                   CASE seq WHEN 1 THEN $3::timestamptz - interval '1 microsecond'
                            WHEN 2 THEN $3 WHEN 151 THEN $4::timestamptz - interval '1 microsecond'
                            WHEN 152 THEN $4 ELSE $3 + interval '1 hour' END
            FROM generate_series(1, 154) AS seq
        """, room, user, start, end)
        store = Postgres(pool)
        before = await store.advance_read_state(room, user, 154)
        for limit in [1, 20, 100]:
            total, source = await store.range_summary_source(room, start, end, limit)
            assert total == 150
            assert [row["seq"] for row in source] == list(range(152 - limit, 152))
        assert await store.range_summary_source(room, start - timedelta(days=2), start - timedelta(days=1), 20) == (0, [])
        assert await store.read_state(room, user) == before


@pytest.mark.asyncio
async def test_voice_only_visit_and_mixed_range_share_the_cached_transcript():
    room, reader, sender, voice = (uuid4() for _ in range(4))
    async with asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1) as pool:
        store = Postgres(pool)
        await pool.execute("INSERT INTO chat.conversation_counter VALUES ($1, 2)", room)
        await pool.execute("""INSERT INTO chat.attachments
            (id, conversation_id, uploader_id, object_key, kind, file_name, media_type, byte_size, duration_ms)
            VALUES ($1,$2,$3,$4,'audio','voice.wav','audio/wav',100,1000)""", voice, room, sender, str(voice))
        await pool.execute("""INSERT INTO chat.messages
            (id, conversation_id, seq, sender_id, sender_username, client_message_id, content, attachment_id)
            VALUES (gen_random_uuid(),$1,1,$2,'reader',gen_random_uuid(),'{"type":"text","text":"Meeting"}',NULL),
                   (gen_random_uuid(),$1,2,$3,'sender',gen_random_uuid(),'{"type":"audio"}',$4)""",
            room, reader, sender, voice)
        visit = uuid4()
        assert (await store.open_conversation(room, reader, visit))["opened_unread_count"] == 1
        state, unread = await store.unread_summary_source(room, reader, visit)
        assert state["source_total"] == 1 and [m["audio_id"] for m in unread] == [voice]
        start = datetime.fromisoformat(unread[0]["sent_at"]) - timedelta(hours=1)
        total, both = await store.range_summary_source(room, start, start + timedelta(hours=2), 2)
        assert total == 2 and [m["seq"] for m in both] == [1, 2]
        assert (await store.range_summary_source(room, start, start + timedelta(hours=2), 1))[1] == unread
        app = SimpleNamespace(transcriber=VoiceTranscriber(pool, None), summarizer=AsyncMock())
        app.transcriber._transcribe = Mock(side_effect=OSError("storage temporarily unavailable"))
        with pytest.raises(ChatError, match="Chưa chép được tin thoại"):
            await summarize_sources(app, both)
        assert await pool.fetchval("SELECT transcript IS NULL FROM chat.attachments WHERE id=$1", voice)
        app.summarizer.summarize.assert_not_awaited()
        app.transcriber._transcribe = Mock(return_value="Họp lúc chín giờ. See you there.")
        await asyncio.gather(summarize_sources(app, unread), summarize_sources(app, both))
        app.transcriber._transcribe.assert_called_once_with(str(voice))
        assert any([m["text"] for m in call.args[0]] == ["Meeting", "Họp lúc chín giờ. See you there."]
                   for call in app.summarizer.summarize.await_args_list)
        await pool.execute("UPDATE chat.attachments SET transcript='' WHERE id=$1", voice)
        app.summarizer.summarize.reset_mock()
        assert await summarize_sources(app, unread) == ([], None)
        app.summarizer.summarize.assert_not_awaited()
