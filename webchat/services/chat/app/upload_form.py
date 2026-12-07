from python_multipart.exceptions import MultipartParseError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from .domain import ChatError


LIMIT = {"audio": 10 * 1024**2, "file": 25 * 1024**2}


class AttachmentForm(MultiPartParser):
    """Count file bytes before Starlette writes each chunk to the spool."""

    def __init__(self, request):
        super().__init__(request.headers, request.stream(), max_files=1, max_fields=1)
        self.file_size = 0
        self.file_limit = LIMIT["file"]
        self.complete = False

    def check_size(self):
        if self.file_size > self.file_limit:
            raise ChatError("UPLOAD_TOO_LARGE", 413, "Attachment exceeds its size limit.")

    def on_part_data(self, data, start, end):
        if self._current_part.file is not None:
            self.file_size += end - start
            self.check_size()
        super().on_part_data(data, start, end)

    def on_part_end(self):
        super().on_part_end()
        field, value = self.items[-1]
        if field == "kind" and value == "audio":
            self.file_limit = LIMIT["audio"]
            # A browser can also submit the file part before kind.
            self.check_size()

    def on_end(self):
        self.complete = True

    async def read(self):
        try:
            form = await self.parse()
            kind, file = form.get("kind"), form.get("file")
            if not self.complete or kind not in ("audio", "file") or not isinstance(file, UploadFile):
                raise ChatError("VALIDATION_ERROR", 422, "Expected one kind and one file.")
            name = (file.filename or "").replace("\\", "/").rsplit("/", 1)[-1]
            if not self.file_size or not name or len(name) > 255 or "\x00" in name:
                raise ChatError("INVALID_ATTACHMENT", 422, "Invalid filename or empty attachment.")
            return kind, name, await file.read()
        except (MultipartParseError, MultiPartException):
            raise ChatError("VALIDATION_ERROR", 422, "Invalid multipart form.") from None
        finally:
            # Includes a partially received file on size rejection or disconnect.
            for spool in self._files_to_close_on_error:
                spool.close()
