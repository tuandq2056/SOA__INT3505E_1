import uuid

import httpx

from tests.helpers import (
    API,
    check_error,
    create_group_id,
    get_permissions,
    make_friends,
    new_person,
    open_direct_chat,
)


def test_friends_can_read_and_send():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)
    chat_id = open_direct_chat(long, lam)

    for person in [long, lam]:
        response = get_permissions(chat_id, person)
        assert response.status_code == 200
        assert response.json() == {"can_read": True, "can_send": True}


def test_outsider_and_missing_chat_both_get_404():
    long = new_person()
    lam = new_person()
    stranger = new_person()
    make_friends(long, lam)
    chat_id = open_direct_chat(long, lam)

    check_error(get_permissions(chat_id, stranger), 404, "CONVERSATION_NOT_FOUND")
    check_error(get_permissions(str(uuid.uuid4()), long), 404, "CONVERSATION_NOT_FOUND")


def test_after_unfriend_can_read_but_not_send_until_friends_again():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)
    chat_id = open_direct_chat(long, lam)

    response = httpx.delete(API + "/friends/" + lam.id, headers=long.headers)
    assert response.status_code == 204

    assert get_permissions(chat_id, lam).json() == {"can_read": True, "can_send": False}
    assert get_permissions(chat_id, long).json() == {"can_read": True, "can_send": False}

    make_friends(lam, long)
    assert get_permissions(chat_id, lam).json() == {"can_read": True, "can_send": True}


def test_group_members_can_read_and_send():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    group_id = create_group_id(long, "Nhóm", [lam, nam])

    for person in [long, lam, nam]:
        response = get_permissions(group_id, person)
        assert response.status_code == 200
        assert response.json() == {"can_read": True, "can_send": True}

    response = httpx.delete(API + "/friends/" + lam.id, headers=long.headers)
    assert response.status_code == 204
    assert get_permissions(group_id, lam).json() == {"can_read": True, "can_send": True}


def test_outsider_of_group_gets_404():
    long = new_person()
    lam = new_person()
    nam = new_person()
    stranger = new_person()
    make_friends(long, lam)
    make_friends(long, nam)
    group_id = create_group_id(long, "Nhóm", [lam, nam])

    check_error(get_permissions(group_id, stranger), 404, "CONVERSATION_NOT_FOUND")
