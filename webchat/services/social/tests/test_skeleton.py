import asyncio
import uuid

import httpx

from app.domain import SocialError
from app.security import Identity, Tokens
from tests.helpers import API, IDENTITY, INTERNAL, check_error, new_person, service_headers


def test_ready_through_gateway():
    response = httpx.get("http://gateway:8080/health/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ready"}


def test_public_route_needs_user_token():
    check_error(httpx.get(API + "/friends"), 401, "UNAUTHENTICATED")
    check_error(httpx.get(API + "/friends", headers={"Authorization": "Bearer abc"}), 401, "UNAUTHENTICATED")
    check_error(httpx.get(API + "/friends", headers=service_headers()), 401, "UNAUTHENTICATED")


def test_internal_route_needs_chat_token():
    url = INTERNAL + "/conversations/" + str(uuid.uuid4()) + "/members/" + str(uuid.uuid4()) + "/permissions"
    check_error(httpx.get(url, headers=new_person().headers), 401, "UNAUTHENTICATED")
    check_error(httpx.get(url, headers=service_headers("identity")), 403, "SERVICE_FORBIDDEN")


def test_gateway_hides_internal_route():
    url = "http://gateway:8080/internal/v1/conversations/" + str(uuid.uuid4()) + "/members/x/permissions"
    response = httpx.get(url, headers=service_headers())
    assert response.status_code == 404


def test_invalid_body_gives_validation_error():
    response = httpx.post(API + "/friend-requests", json={"recipient_id": "abc"}, headers=new_person().headers)
    error = check_error(response, 422, "VALIDATION_ERROR")
    assert error["fields"][0]["field"] == "recipient_id"


async def find_user_in_identity(user_id, identity_url=IDENTITY):
    async with httpx.AsyncClient(base_url=identity_url, timeout=1.5) as http:
        identity = Identity(http, Tokens())
        return await identity.find_user(user_id)


def test_identity_finds_registered_user():
    person = new_person()
    user = asyncio.run(find_user_in_identity(uuid.UUID(person.id)))
    assert str(user.id) == person.id
    assert user.username == person.username


def test_identity_returns_none_for_unknown_user():
    user = asyncio.run(find_user_in_identity(uuid.uuid4()))
    assert user is None


def test_identity_down_gives_503():
    wrong_url = "http://identity-test:9"
    try:
        asyncio.run(find_user_in_identity(uuid.uuid4(), wrong_url))
        assert False, "phải báo IDENTITY_UNAVAILABLE"
    except SocialError as error:
        assert error.status == 503
        assert error.code == "IDENTITY_UNAVAILABLE"
