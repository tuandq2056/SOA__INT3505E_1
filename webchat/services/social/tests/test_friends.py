import base64

import httpx

from tests.helpers import API, check_error, make_friends, new_person, open_direct_chat


def list_friends(person, params):
    response = httpx.get(API + "/friends", params=params, headers=person.headers)
    assert response.status_code == 200, response.text
    return response.json()


def delete_friend(person, friend):
    return httpx.delete(API + "/friends/" + friend.id, headers=person.headers)


def test_both_see_each_other_right_after_accept():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)

    assert list_friends(long, {})["items"] == [{"id": lam.id, "username": lam.username}]
    assert list_friends(lam, {})["items"] == [{"id": long.id, "username": long.username}]


def test_list_friends_sorted_by_username():
    long = new_person()
    lam = new_person()
    nam = new_person()
    make_friends(long, lam)
    make_friends(nam, long)

    lam_json = {"id": lam.id, "username": lam.username}
    nam_json = {"id": nam.id, "username": nam.username}
    if lam.username < nam.username:
        expected = [lam_json, nam_json]
    else:
        expected = [nam_json, lam_json]

    page = list_friends(long, {})
    assert page["items"] == expected
    assert page["next_cursor"] is None


def test_list_friends_pages_with_cursor():
    long = new_person()
    usernames = []
    for i in range(3):
        friend = new_person()
        make_friends(long, friend)
        usernames.append(friend.username)

    page_1 = list_friends(long, {"limit": 2})
    assert len(page_1["items"]) == 2
    assert page_1["next_cursor"] is not None

    page_2 = list_friends(long, {"limit": 2, "cursor": page_1["next_cursor"]})
    assert len(page_2["items"]) == 1
    assert page_2["next_cursor"] is None

    seen = []
    for item in page_1["items"] + page_2["items"]:
        seen.append(item["username"])
    assert seen == sorted(usernames)


def test_list_friends_rejects_bad_cursor():
    long = new_person()
    numbers_cursor = base64.urlsafe_b64encode(b"[1, 2]").decode("ascii")

    for bad_cursor in ["abc", numbers_cursor]:
        response = httpx.get(API + "/friends", params={"cursor": bad_cursor}, headers=long.headers)
        check_error(response, 422, "INVALID_CURSOR")


def test_delete_friend_removes_both_sides_and_can_repeat():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)

    assert delete_friend(long, lam).status_code == 204
    assert delete_friend(long, lam).status_code == 204
    assert delete_friend(lam, long).status_code == 204

    assert list_friends(long, {})["items"] == []
    assert list_friends(lam, {})["items"] == []


def test_friends_again_get_the_same_direct_chat():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)
    chat_id = open_direct_chat(long, lam)

    delete_friend(lam, long)
    response = httpx.put(API + "/conversations/direct/" + lam.id, headers=long.headers)
    check_error(response, 403, "FRIENDSHIP_REQUIRED")

    make_friends(long, lam)
    response = httpx.put(API + "/conversations/direct/" + lam.id, headers=long.headers)
    assert response.status_code == 200
    assert response.json()["id"] == chat_id
