import uuid

import httpx

from tests.helpers import (
    API,
    check_error,
    create_group_id,
    get_conversations,
    make_friends,
    new_person,
    open_direct_chat,
)


def get_members(person, conversation_id, params):
    url = API + "/conversations/" + conversation_id + "/members"
    return httpx.get(url, params=params, headers=person.headers)


def test_list_has_direct_chat_and_group_newest_first():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    chat_id = open_direct_chat(long, lam)
    group_id = create_group_id(long, "Nhóm", [lam, nam])

    response = get_conversations(long, {})
    assert response.status_code == 200
    body = response.json()
    assert body["next_cursor"] is None

    items = body["items"]
    assert len(items) == 2
    assert items[0]["id"] == group_id
    assert items[0]["type"] == "group"
    assert items[1]["id"] == chat_id
    assert items[1]["type"] == "direct"
    assert items[1]["peer"]["id"] == lam.id


def test_pages_have_no_duplicates_or_gaps():
    long = new_person()
    expected_ids = []
    for number in range(4):
        friend = new_person()
        make_friends(long, friend)
        chat_id = open_direct_chat(long, friend)
        # Hội thoại mới nhất đứng đầu nên chèn vào đầu danh sách.
        expected_ids.insert(0, chat_id)

    seen_ids = []
    cursor = None
    # Đọc tối đa 10 trang để test không lặp mãi nếu cursor bị lỗi.
    for page_number in range(1, 11):
        params = {"limit": 2}
        if cursor is not None:
            params["cursor"] = cursor

        response = get_conversations(long, params)
        assert response.status_code == 200
        body = response.json()
        for item in body["items"]:
            seen_ids.append(item["id"])

        cursor = body["next_cursor"]
        if cursor is None:
            break

    assert cursor is None
    assert page_number == 2
    assert seen_ids == expected_ids


def test_get_one_direct_chat_and_one_group():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    chat_id = open_direct_chat(long, lam)
    group_id = create_group_id(long, "Nhóm", [lam, nam])

    response = httpx.get(API + "/conversations/" + chat_id, headers=lam.headers)
    assert response.status_code == 200
    assert response.json()["peer"]["id"] == long.id

    response = httpx.get(API + "/conversations/" + group_id, headers=nam.headers)
    assert response.status_code == 200
    group = response.json()
    assert group["name"] == "Nhóm"
    assert group["member_count"] == 3


def test_outsider_and_missing_id_both_get_404():
    long = new_person()
    lam = new_person()
    stranger = new_person()
    make_friends(long, lam)
    chat_id = open_direct_chat(long, lam)
    missing_id = str(uuid.uuid4())

    response = httpx.get(API + "/conversations/" + chat_id, headers=stranger.headers)
    check_error(response, 404, "CONVERSATION_NOT_FOUND")
    check_error(get_members(stranger, chat_id, {}), 404, "CONVERSATION_NOT_FOUND")

    response = httpx.get(API + "/conversations/" + missing_id, headers=long.headers)
    check_error(response, 404, "CONVERSATION_NOT_FOUND")
    check_error(get_members(long, missing_id, {}), 404, "CONVERSATION_NOT_FOUND")


def test_members_sorted_by_username_in_pages():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    group_id = create_group_id(long, "Nhóm", [lam, nam])

    first_page = get_members(long, group_id, {"limit": 2}).json()
    next_params = {"limit": 2, "cursor": first_page["next_cursor"]}
    second_page = get_members(long, group_id, next_params).json()
    assert second_page["next_cursor"] is None

    names = []
    for item in first_page["items"]:
        names.append(item["username"])
    for item in second_page["items"]:
        names.append(item["username"])
    assert names == sorted([long.username, lam.username, nam.username])


def test_bad_cursor_is_422():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)
    chat_id = open_direct_chat(long, lam)

    check_error(get_conversations(long, {"cursor": "abc"}), 422, "INVALID_CURSOR")
    check_error(get_members(long, chat_id, {"cursor": "abc"}), 422, "INVALID_CURSOR")
