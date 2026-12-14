import asyncio
import io
import json
import logging
import math
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import quote
from uuid import UUID, uuid4

import asyncpg
import magic
from fastapi import APIRouter, Request, Response
from minio import Minio
from minio.error import MinioException, S3Error
from urllib3 import PoolManager, Timeout
from urllib3.exceptions import HTTPError

from .domain import ChatError, unavailable
from .postgres import attachment
from .security import ReadMember, SendMember
from .upload_form import AttachmentForm

router = APIRouter(prefix="/api/v1/conversations/{conversation_id}/attachments")
ALLOWED_FILE_MIMES = frozenset({
    "text/plain", "application/pdf",
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/x-ms-bmp", "image/avif",
    "video/mp4", "video/webm", "video/quicktime", "video/x-m4v", "video/ogg",
    "audio/mpeg", "audio/wav", "audio/x-wav", "audio/ogg", "audio/mp4", "audio/x-m4a",
    "audio/webm", "audio/aac", "audio/x-hx-aac-adts", "audio/flac", "audio/x-flac",
})
FORMATS = {"matroska,webm": "audio/webm", "ogg": "audio/ogg", "mov,mp4,m4a,3gp,3g2,mj2": "audio/mp4",
           "mp3": "audio/mpeg", "wav": "audio/wav"}
# These ffprobe demuxers also accept containers outside the audio allowlist.
CONTAINER_MIMES = {"audio/webm": {"audio/webm", "video/webm"},
                   "audio/mp4": {"audio/mp4", "video/mp4", "application/mp4", "audio/x-m4a"}}


def metadata(kind, data):
    if kind == "file":
        mime = magic.from_buffer(data[:8192], mime=True)
        # libmagic labels even a single printable ASCII character as binary.
        if mime == "application/octet-stream" and len(data) == 1 and 32 <= data[0] <= 126:
            mime = "text/plain"
        if mime not in ALLOWED_FILE_MIMES:
            raise ChatError("UNSUPPORTED_MEDIA_TYPE", 415, "Unsupported file type.")
        return mime, None
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "audio"
        path.write_bytes(data)
        args = ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist",
                "matroska,webm,ogg,mov,mp3,wav", "-show_entries", "format=format_name,duration:stream=codec_type",
                "-of", "json", str(path)]
        try:
            info = json.loads(subprocess.check_output(args, timeout=5, stderr=subprocess.DEVNULL))
            fmt = info["format"]
            if fmt["format_name"] not in FORMATS or {s["codec_type"] for s in info["streams"]} != {"audio"}:
                raise ChatError("UNSUPPORTED_MEDIA_TYPE", 415, "Expected an audio recording.")
            mime = FORMATS[fmt["format_name"]]
            if mime in CONTAINER_MIMES and magic.from_buffer(data[:8192], mime=True) not in CONTAINER_MIMES[mime]:
                raise ChatError("UNSUPPORTED_MEDIA_TYPE", 415, "Unsupported audio container.")
            if "duration" in fmt:
                seconds = float(fmt["duration"])
            else:
                # Browser MediaRecorder can omit the WebM duration header.
                args[args.index("-show_entries")+1] = "packet=pts_time,duration_time"
                packets = json.loads(subprocess.check_output(args, timeout=5, stderr=subprocess.DEVNULL))["packets"]
                seconds = max(float(p["pts_time"]) + float(p.get("duration_time", 0)) for p in packets)
            if not math.isfinite(seconds) or not 0 <= seconds <= 300:
                raise ChatError("INVALID_ATTACHMENT", 422, "Audio must be at most 300 seconds.")
            return mime, round(seconds * 1000)
        except (ValueError, KeyError, subprocess.SubprocessError):
            raise ChatError("UNSUPPORTED_MEDIA_TYPE", 415, "Cannot inspect this audio recording.") from None


class Objects:
    def __init__(self):
        self.client = Minio(os.environ["MINIO_ENDPOINT"], access_key=os.environ["MINIO_ACCESS_KEY"],
                            secret_key=os.environ["MINIO_SECRET_KEY"], secure=os.environ.get("MINIO_TLS") == "true",
                            http_client=PoolManager(timeout=Timeout(connect=2, read=10), retries=False))
        self.bucket = os.environ.get("MINIO_BUCKET", "chat-attachments")

    def put(self, key, data, mime):
        try:
            self.client.put_object(self.bucket, key, io.BytesIO(data), len(data), mime)
        except S3Error as exc:
            if exc.code != "NoSuchBucket":
                raise
            try:
                self.client.make_bucket(self.bucket)
            except S3Error as race:
                if race.code != "BucketAlreadyOwnedByYou":
                    raise
            self.client.put_object(self.bucket, key, io.BytesIO(data), len(data), mime)

    def get(self, key):
        obj = self.client.get_object(self.bucket, key)
        try:
            return obj.read()
        finally:
            obj.close()
            obj.release_conn()

    def remove(self, key):
        try:
            self.client.remove_object(self.bucket, key)
        except S3Error as exc:
            if exc.code not in ("NoSuchKey", "NoSuchBucket"):
                raise


async def expire_attachments(db, objects):
    # The FK protects a concurrent bind. Delete metadata and bytes under the
    # same row lock; a storage failure rolls back so deletion can be retried.
    async with db.transaction():
        rows = await db.fetch("""WITH expired AS MATERIALIZED (
            SELECT a.id FROM chat.attachments a WHERE a.expires_at <= now()
            AND NOT EXISTS (SELECT 1 FROM chat.messages m WHERE m.attachment_id = a.id)
            ORDER BY a.expires_at LIMIT 16 FOR UPDATE OF a SKIP LOCKED
        ) DELETE FROM chat.attachments a USING expired WHERE a.id=expired.id RETURNING a.object_key""")
        for row in rows:
            await asyncio.to_thread(objects.remove, row["object_key"])
    return len(rows)


async def clean_pending(pool, objects):
    while True:
        try:
            async with pool.acquire() as db:
                if await expire_attachments(db, objects):
                    continue
        except (asyncpg.PostgresError, MinioException, HTTPError, OSError):
            logging.getLogger(__name__).exception("Could not remove expired attachments")
        await asyncio.sleep(60)


@router.post("", status_code=201)
async def upload(request: Request, conversation_id: UUID, user: SendMember):
    content_type = request.headers.get("Content-Type", "").partition(";")[0].strip().lower()
    if not content_type:
        raise ChatError("VALIDATION_ERROR", 422, "Expected a multipart form.")
    if content_type != "multipart/form-data":
        raise ChatError("UNSUPPORTED_MEDIA_TYPE", 415, "Expected multipart/form-data.")
    kind, name, data = await AttachmentForm(request).read()
    mime, duration = await asyncio.to_thread(metadata, kind, data)
    attachment_id = uuid4()
    key = f"{conversation_id}/{attachment_id}"
    pool = request.app.state.store.pool
    # Record the object key before writing bytes. An interrupted upload stays tracked
    # and inaccessible. Its 24-hour pending window starts only after MinIO succeeds.
    async with pool.acquire() as db:
        await db.execute("""INSERT INTO chat.attachments
            (id, conversation_id, uploader_id, object_key, kind, file_name, media_type, byte_size, duration_ms, upload_complete)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false)""",
            attachment_id, conversation_id, user.id, key, kind, name, mime, len(data), duration)
        async with db.transaction():
            # Keep the cleaner away during a write. Readers see upload_complete
            # only after both MinIO and the new expiry have been committed.
            locked = await db.fetchval("SELECT id FROM chat.attachments WHERE id=$1 FOR UPDATE", attachment_id)
            if locked is None:
                raise unavailable()
            try:
                await asyncio.to_thread(request.app.state.objects.put, key, data, mime)
            except (MinioException, HTTPError, OSError):
                raise unavailable() from None
            row = await db.fetchrow("""UPDATE chat.attachments SET upload_complete=true,
                expires_at=clock_timestamp()+interval '24 hours' WHERE id=$1 RETURNING *""", attachment_id)
    return attachment(row)


@router.get("/{attachment_id}/content")
async def download(request: Request, conversation_id: UUID, attachment_id: UUID, user: ReadMember):
    row = await request.app.state.store.pool.fetchrow("""SELECT a.* FROM chat.attachments a
        WHERE a.id=$1 AND a.conversation_id=$2 AND a.upload_complete AND ((a.uploader_id=$3 AND a.expires_at>now())
        OR EXISTS (SELECT 1 FROM chat.messages m WHERE m.attachment_id=a.id))""", attachment_id, conversation_id, user.id)
    if row is None:
        raise ChatError("ATTACHMENT_NOT_FOUND", 404, "Attachment not found.")
    try:
        data = await asyncio.to_thread(request.app.state.objects.get, row["object_key"])
    except S3Error as exc:
        if exc.code == "NoSuchKey":
            # A pending download can overlap expiry between the query and the object read.
            raise ChatError("ATTACHMENT_NOT_FOUND", 404, "Attachment not found.") from None
        raise unavailable() from None
    except (MinioException, HTTPError, OSError):
        raise unavailable() from None
    disposition = "inline" if row["kind"] == "audio" else "attachment"
    return Response(data, headers={"Content-Type": row["media_type"], "Cache-Control": "private, no-store",
                    "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(row['file_name'], safe='')}"})
