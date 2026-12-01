import httpx

from tests.helpers import API, check_error, make_friends, new_person, run_at_same_time


def test_both_open_direct_chat_at_same_time():
    long = new_person()
    lam = new_person()
    make_friends(long, lam)

    def long_opens_chat():
        return httpx.put(API + "/conversations/direct/" + lam.id, headers=long.headers)

    def lam_opens_chat():
        return httpx.put(API + "/conversations/direct/" + long.id, headers=lam.headers)

    results = run_at_same_time(long_opens_chat, lam_opens_chat)
    long_result = results[0]
    lam_result = results[1]

    assert sorted([long_result.status_code, lam_result.status_code]) == [200, 201]
    assert long_result.json()["id"] == lam_result.json()["id"]
    assert long_result.json()["peer"]["id"] == lam.id
    assert lam_result.json()["peer"]["id"] == long.id


def test_direct_chat_errors():
    long = new_person()
    lam = new_person()

    response = httpx.put(API + "/conversations/direct/" + lam.id, headers=long.headers)
    check_error(response, 403, "FRIENDSHIP_REQUIRED")

    response = httpx.put(API + "/conversations/direct/" + long.id, headers=long.headers)
    check_error(response, 422, "SELF_CONVERSATION")
