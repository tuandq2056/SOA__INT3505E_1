import asyncio
import io
import json
import math
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import quote
from uuid import UUID, uuid4

import magic
from fastapi import APIRouter, Request, Response
from minio import Minio
from minio.error import S3Error
from starlette.datastructures import UploadFile
from urllib3 import PoolManager, Timeout
from urllib3.exceptions import HTTPError

from .domain import ChatError, unavailable
from .postgres import attachment

router = APIRouter(prefix="/api/v1/conversations/{conversation_id}/attachments")
LIMIT = {"audio": 10 * 1024**2, "file": 25 * 1024**2}
FORMATS = {"matroska,webm": "audio/webm", "ogg": "audio/ogg", "mov,mp4,m4a,3gp,3g2,mj2": "audio/mp4",
           "mp3": "audio/mpeg", "wav": "audio/wav"}


def metadata(kind, data):
    if kind == "file":
        return magic.from_buffer(data[:8192], mime=True), None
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
            if "duration" in fmt:
                seconds = float(fmt["duration"])
            else:
                # Browser MediaRecorder can omit the WebM duration header.
                args[args.index("-show_entries")+1] = "packet=pts_time,duration_time"
                packets = json.loads(subprocess.check_output(args, timeout=5, stderr=subprocess.DEVNULL))["packets"]
                seconds = max(float(p["pts_time"]) + float(p.get("duration_time", 0)) for p in packets)
            if not math.isfinite(seconds) or not 0 <= seconds <= 300:
                raise ChatError("INVALID_ATTACHMENT", 422, "Audio must be at most 300 seconds.")
            return FORMATS[fmt["format_name"]], round(seconds * 1000)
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


async def authorize(request, room, permission):
    scheme, _, bearer = request.headers.get("authorization", "").partition(" ")
    user = request.app.state.tokens.authenticate(bearer if scheme.lower() == "bearer" else "")
    await request.app.state.permissions.require(room, user.id, permission)
    return user


@router.post("", status_code=201)
async def upload(request: Request, conversation_id: UUID):
    user = await authorize(request, conversation_id, "can_send")
    async with request.form(max_files=2, max_fields=2) as form:
        kind, file = form.get("kind"), form.get("file")
        if (len(form.multi_items()) != 2 or kind not in ("audio", "file")
                or not isinstance(file, UploadFile) or not file.filename):
            raise ChatError("VALIDATION_ERROR", 422, "Expected one kind and one file.")
        name = file.filename.replace("\\", "/").split("/")[-1]
        data = await file.read(LIMIT[kind] + 1)
    if not data or not name or len(name) > 255 or "\x00" in name:
        raise ChatError("INVALID_ATTACHMENT", 422, "Invalid filename or empty attachment.")
    if len(data) > LIMIT[kind]:
        raise ChatError("UPLOAD_TOO_LARGE", 413, "Attachment exceeds its size limit.")
    mime, duration = await asyncio.to_thread(metadata, kind, data)
    attachment_id = uuid4()
    key = f"{conversation_id}/{attachment_id}"
    pool = request.app.state.store.pool
    # Record the object key before writing bytes. An interrupted upload stays tracked
    # and inaccessible. Its 24-hour pending window starts only after MinIO succeeds.
    await pool.execute("""INSERT INTO chat.attachments
        (id, conversation_id, uploader_id, object_key, kind, file_name, media_type, byte_size, duration_ms, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'-infinity')""",
        attachment_id, conversation_id, user.id, key, kind, name, mime, len(data), duration)
    try:
        await asyncio.to_thread(request.app.state.objects.put, key, data, mime)
    except (S3Error, HTTPError, OSError):
        raise unavailable() from None
    row = await pool.fetchrow("UPDATE chat.attachments SET expires_at=now()+interval '24 hours' WHERE id=$1 RETURNING *",
                              attachment_id)
    return attachment(row)


@router.get("/{attachment_id}/content")
async def download(request: Request, conversation_id: UUID, attachment_id: UUID):
    user = await authorize(request, conversation_id, "can_read")
    row = await request.app.state.store.pool.fetchrow("""SELECT a.* FROM chat.attachments a
        WHERE a.id=$1 AND a.conversation_id=$2 AND ((a.uploader_id=$3 AND a.expires_at>now())
        OR EXISTS (SELECT 1 FROM chat.messages m WHERE m.attachment_id=a.id))""", attachment_id, conversation_id, user.id)
    if row is None:
        raise ChatError("ATTACHMENT_NOT_FOUND", 404, "Attachment not found.")
    try:
        data = await asyncio.to_thread(request.app.state.objects.get, row["object_key"])
    except (S3Error, HTTPError, OSError):
        raise unavailable() from None
    disposition = "inline" if row["kind"] == "audio" else "attachment"
    return Response(data, headers={"Content-Type": row["media_type"], "Cache-Control": "private, no-store",
                    "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(row['file_name'], safe='')}"})
