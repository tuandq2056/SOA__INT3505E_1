import uuid

import httpx

from tests.helpers import (
    API,
    check_error,
    create_group,
    get_conversations,
    make_friends,
    new_person,
    run_at_same_time,
)


def list_conversation_ids(person):
    response = get_conversations(person, {})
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

    name_with_nul = "Nhóm\x00"
    error = check_error(create_group(long, name_with_nul, [lam, nam]), 422, "VALIDATION_ERROR")
    assert error["fields"][0]["field"] == "name"


def test_group_needs_idempotency_key():
    long = new_person()
    body = {"name": "Nhóm", "member_ids": [str(uuid.uuid4()), str(uuid.uuid4())]}
    response = httpx.post(API + "/conversations/groups", json=body, headers=long.headers)
    check_error(response, 422, "VALIDATION_ERROR")


def test_same_key_and_members_in_other_order_returns_the_same_group():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    key = str(uuid.uuid4())

    first = create_group(long, "Nhóm", [lam, nam], key)
    assert first.status_code == 201

    again = create_group(long, "Nhóm", [nam, lam], key)
    assert again.status_code == 200
    assert again.json() == first.json()
    assert list_conversation_ids(long) == [first.json()["id"]]


def test_same_key_with_new_name_is_a_conflict():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    key = str(uuid.uuid4())

    first = create_group(long, "Nhóm", [lam, nam], key)
    assert first.status_code == 201

    check_error(create_group(long, "Nhóm khác", [lam, nam], key), 409, "IDEMPOTENCY_CONFLICT")
    assert list_conversation_ids(long) == [first.json()["id"]]


def test_same_key_at_the_same_time_creates_one_group():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    key = str(uuid.uuid4())

    def send():
        return create_group(long, "Nhóm", [lam, nam], key)

    results = run_at_same_time(send, send)

    codes = sorted([results[0].status_code, results[1].status_code])
    assert codes == [200, 201]
    assert results[0].json()["id"] == results[1].json()["id"]
    assert len(list_conversation_ids(long)) == 1


def test_add_friends_to_existing_group_and_enforce_rules():
    long = new_person()
    lam = new_person()
    nam = new_person()
    minh = new_person()
    stranger = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    make_friends(long, minh)

    created = create_group(long, "Nhóm mở rộng", [lam, nam])
    assert created.status_code == 201
    group = created.json()
    group_id = group["id"]

    # Non-member cannot add anyone
    check_error(
        httpx.post(
            f"{API}/conversations/{group_id}/members",
            json={"member_ids": [minh.id]},
            headers=stranger.headers,
        ),
        404,
        "CONVERSATION_NOT_FOUND",
    )

    # Cannot add non-friend
    check_error(
        httpx.post(
            f"{API}/conversations/{group_id}/members",
            json={"member_ids": [stranger.id]},
            headers=long.headers,
        ),
        403,
        "FRIENDSHIP_REQUIRED",
    )

    # Cannot add duplicate or self
    check_error(
        httpx.post(
            f"{API}/conversations/{group_id}/members",
            json={"member_ids": [minh.id, minh.id]},
            headers=long.headers,
        ),
        422,
        "INVALID_MEMBERS",
    )
    check_error(
        httpx.post(
            f"{API}/conversations/{group_id}/members",
            json={"member_ids": [long.id]},
            headers=long.headers,
        ),
        422,
        "INVALID_MEMBERS",
    )

    # Adding friend succeeds and updates member_count
    added = httpx.post(
        f"{API}/conversations/{group_id}/members",
        json={"member_ids": [minh.id]},
        headers=long.headers,
    )
    assert added.status_code == 200
    updated_group = added.json()
    assert updated_group["member_count"] == 4
    assert group_id in list_conversation_ids(minh)

    members_resp = httpx.get(f"{API}/conversations/{group_id}/members", headers=long.headers)
    assert members_resp.status_code == 200
    assert {m["id"] for m in members_resp.json()["items"]} == {long.id, lam.id, nam.id, minh.id}
