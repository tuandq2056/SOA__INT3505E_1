import schemathesis
from hypothesis import given, settings

from tests.helpers import HTTP

schema = schemathesis.openapi.from_path("/contracts/openapi.yaml")
download = schema["/api/v1/conversations/{conversation_id}/attachments/{attachment_id}/content"]["GET"]


@given(case=download.as_strategy())
@settings(max_examples=8, deadline=None, database=None)
def test_download_requires_bearer(case):
    case.headers.pop("Authorization", None)
    response = case.call(base_url=HTTP)
    assert response.status_code == 401
    case.validate_response(response)
