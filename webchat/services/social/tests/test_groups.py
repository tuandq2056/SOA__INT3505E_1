import uuid

import httpx

from tests.helpers import API, check_error, make_friends, new_person


def create_group(creator, name, members):
    member_ids = []
    for member in members:
        member_ids.append(member.id)

    headers = {
        "Authorization": creator.headers["Authorization"],
        "Idempotency-Key": str(uuid.uuid4()),
    }
    body = {"name": name, "member_ids": member_ids}
    return httpx.post(API + "/conversations/groups", json=body, headers=headers)


def list_conversation_ids(person):
    response = httpx.get(API + "/conversations", headers=person.headers)
    assert response.status_code == 200

    conversation_ids = []
    for conversation in response.json()["items"]:
        conversation_ids.append(conversation["id"])
    return conversation_ids


def test_create_group_with_two_friends():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)

    response = create_group(long, "  Nhóm học SOA  ", [lam, nam])
    assert response.status_code == 201
    group = response.json()
    assert group["type"] == "group"
    assert group["name"] == "Nhóm học SOA"
    assert group["created_by"]["id"] == long.id
    assert group["member_count"] == 3

    for person in [long, lam, nam]:
        assert group["id"] in list_conversation_ids(person)


def test_name_with_80_letters_after_strip_is_ok():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)

    name_80_letters = "a" * 80
    response = create_group(long, "  " + name_80_letters + "  ", [lam, nam])
    assert response.status_code == 201
    assert response.json()["name"] == name_80_letters


def test_one_stranger_cancels_the_whole_group():
    long = new_person()
    lam = new_person()
    stranger = new_person()
    make_friends(long, lam)

    response = create_group(long, "Nhóm", [lam, stranger])
    check_error(response, 403, "FRIENDSHIP_REQUIRED")

    assert list_conversation_ids(long) == []
    assert list_conversation_ids(lam) == []


def test_group_member_errors():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)

    check_error(create_group(long, "Nhóm", [lam]), 422, "INVALID_MEMBERS")
    check_error(create_group(long, "Nhóm", [lam, lam]), 422, "INVALID_MEMBERS")
    check_error(create_group(long, "Nhóm", [lam, nam, long]), 422, "INVALID_MEMBERS")

    only_spaces = "   "
    error = check_error(create_group(long, only_spaces, [lam, nam]), 422, "VALIDATION_ERROR")
    assert error["fields"][0]["field"] == "name"

    name_81_letters = "a" * 81
    error = check_error(create_group(long, name_81_letters, [lam, nam]), 422, "VALIDATION_ERROR")
    assert error["fields"][0]["field"] == "name"


def test_group_needs_idempotency_key():
    long = new_person()
    body = {"name": "Nhóm", "member_ids": [str(uuid.uuid4()), str(uuid.uuid4())]}
    response = httpx.post(API + "/conversations/groups", json=body, headers=long.headers)
    check_error(response, 422, "VALIDATION_ERROR")
