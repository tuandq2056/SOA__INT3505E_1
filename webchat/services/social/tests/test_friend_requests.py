import threading
import uuid

import httpx
import pytest

from tests.helpers import API, check_error, make_friends, new_person

todo_12 = pytest.mark.xfail(reason="TODO #12 SOC3 (cần #10)", strict=True)


def send_invite(sender, recipient_id):
    return httpx.post(API + "/friend-requests", json={"recipient_id": recipient_id}, headers=sender.headers)


def run_at_same_time(task_a, task_b):
    results = [None, None]

    def run_a():
        results[0] = task_a()

    def run_b():
        results[1] = task_b()

    thread_a = threading.Thread(target=run_a)
    thread_b = threading.Thread(target=run_b)
    thread_a.start()
    thread_b.start()
    thread_a.join()
    thread_b.join()
    return results


def test_invite_and_send_again():
    long = new_person()
    lam = new_person()

    first = send_invite(long, lam.id)
    assert first.status_code == 201
    invite = first.json()
    assert invite["sender"] == {"id": long.id, "username": long.username}
    assert invite["recipient"] == {"id": lam.id, "username": lam.username}
    assert invite["status"] == "pending"

    again = send_invite(long, lam.id)
    assert again.status_code == 200
    assert again.json()["id"] == invite["id"]


def test_reverse_invite_points_to_existing_one():
    long = new_person()
    lam = new_person()
    lam_invite = send_invite(lam, long.id).json()

    error = check_error(send_invite(long, lam.id), 409, "INCOMING_REQUEST_EXISTS")
    assert error["related_id"] == lam_invite["id"]


def test_two_people_invite_each_other_at_same_time():
    long = new_person()
    lam = new_person()

    def long_invites_lam():
        return send_invite(long, lam.id)

    def lam_invites_long():
        return send_invite(lam, long.id)

    results = run_at_same_time(long_invites_lam, lam_invites_long)

    codes = sorted([results[0].status_code, results[1].status_code])
    assert codes == [201, 409]


def test_invite_errors():
    long = new_person()
    check_error(send_invite(long, long.id), 422, "SELF_INVITE")
    check_error(send_invite(long, str(uuid.uuid4())), 404, "USER_NOT_FOUND")

    lam = new_person()
    make_friends(long, lam)
    check_error(send_invite(long, lam.id), 409, "ALREADY_FRIENDS")


def test_only_recipient_can_accept():
    long = new_person()
    lam = new_person()
    request_id = send_invite(long, lam.id).json()["id"]
    url = API + "/friend-requests/" + request_id

    check_error(httpx.patch(url, json={"status": "accepted"}, headers=long.headers), 403, "ACTION_FORBIDDEN")

    assert httpx.patch(url, json={"status": "accepted"}, headers=lam.headers).status_code == 200
    assert httpx.patch(url, json={"status": "accepted"}, headers=lam.headers).status_code == 200

    check_error(httpx.patch(url, json={"status": "cancelled"}, headers=long.headers), 409, "REQUEST_CLOSED")


def test_cancel_and_accept_at_same_time():
    long = new_person()
    lam = new_person()
    request_id = send_invite(long, lam.id).json()["id"]
    url = API + "/friend-requests/" + request_id

    def long_cancels():
        return httpx.patch(url, json={"status": "cancelled"}, headers=long.headers)

    def lam_accepts():
        return httpx.patch(url, json={"status": "accepted"}, headers=lam.headers)

    results = run_at_same_time(long_cancels, lam_accepts)

    codes = sorted([results[0].status_code, results[1].status_code])
    assert codes == [200, 409]


@todo_12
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


@todo_12
def test_direct_chat_errors():
    long = new_person()
    lam = new_person()

    response = httpx.put(API + "/conversations/direct/" + lam.id, headers=long.headers)
    check_error(response, 403, "FRIENDSHIP_REQUIRED")

    response = httpx.put(API + "/conversations/direct/" + long.id, headers=long.headers)
    check_error(response, 422, "SELF_CONVERSATION")
