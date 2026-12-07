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
