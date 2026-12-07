import pytest
from starlette.requests import Request

from app.domain import ChatError
from app.upload_form import AttachmentForm


def multipart_request(chunks):
    chunks = iter(chunks)

    async def receive():
        return {"type": "http.request", "body": next(chunks), "more_body": True}

    return Request({"type": "http", "headers": [(b"content-type", b"multipart/form-data; boundary=part")]}, receive)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,limit_mib", [("audio", 10), ("file", 25)])
async def test_chunked_upload_stops_reading_at_limit(kind, limit_mib):
    def chunks():
        yield (f'--part\r\nContent-Disposition: form-data; name="kind"\r\n\r\n{kind}\r\n'
               '--part\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n\r\n').encode()
        block = bytes(1024**2)
        for _ in range(limit_mib):
            yield block
        yield b"x"
        pytest.fail("Read past the first oversized chunk")

    with pytest.raises(ChatError) as error:
        await AttachmentForm(multipart_request(chunks())).read()
    assert (error.value.status, error.value.code) == (413, "UPLOAD_TOO_LARGE")


@pytest.mark.asyncio
async def test_audio_limit_when_kind_arrives_after_file():
    chunks = [b'--part\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n\r\n',
              bytes(10 * 1024**2 + 1),
              b'\r\n--part\r\nContent-Disposition: form-data; name="kind"\r\n\r\naudio\r\n--part--\r\n']
    with pytest.raises(ChatError) as error:
        await AttachmentForm(multipart_request(chunks)).read()
    assert (error.value.status, error.value.code) == (413, "UPLOAD_TOO_LARGE")
