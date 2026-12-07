import os
import threading
import time
import uuid

import httpx
import jwt

API = "http://gateway:8080/api/v1"
INTERNAL = "http://social:8000/internal/v1"
IDENTITY = os.environ["IDENTITY_BASE_URL"]
ISSUER = os.environ["SOCIAL_JWT_ISSUER"]


class Person:
    def __init__(self, id, username, headers):
        self.id = id
        self.username = username
        self.headers = headers


def new_person():
    user_id = str(uuid.uuid4())
    username = "u_" + user_id[:8]

    response = httpx.put(IDENTITY + "/fixtures/users/" + user_id, json={"username": username})
    response.raise_for_status()

    claims = {
        "iss": ISSUER,
        "aud": "webchat",
        "sub": user_id,
        "username": username,
        "exp": int(time.time()) + 3600,
    }
    token = jwt.encode(claims, os.environ["SOCIAL_USER_JWT_KEY"], algorithm="HS256")
    return Person(user_id, username, {"Authorization": "Bearer " + token})


def service_headers(service_name="chat"):
    now = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": "social-internal",
        "sub": service_name,
        "iat": now,
        "exp": now + 60,
    }
    token = jwt.encode(claims, os.environ["SOCIAL_INTERNAL_JWT_KEY"], algorithm="HS256")
    return {"Authorization": "Bearer " + token}


def check_error(response, status, code):
    assert response.status_code == status, response.text

    body = response.json()
    assert len(body) == 2
    assert "request_id" in body
    assert "error" in body
    uuid.UUID(body["request_id"])
    assert body["error"]["code"] == code
    assert body["error"]["message"] != ""
    return body["error"]


def make_friends(person_a, person_b):
    invite = httpx.post(API + "/friend-requests", json={"recipient_id": person_b.id}, headers=person_a.headers)
    assert invite.status_code == 201, invite.text
    request_id = invite.json()["id"]

    accept = httpx.patch(API + "/friend-requests/" + request_id, json={"status": "accepted"}, headers=person_b.headers)
    assert accept.status_code == 200, accept.text


def open_direct_chat(person_a, person_b):
    response = httpx.put(API + "/conversations/direct/" + person_b.id, headers=person_a.headers)
    assert response.status_code in (200, 201), response.text
    return response.json()["id"]


def create_group(creator, name, members, idempotency_key=None):
    member_ids = []
    for member in members:
        member_ids.append(member.id)

    if idempotency_key is None:
        idempotency_key = str(uuid.uuid4())

    headers = {
        "Authorization": creator.headers["Authorization"],
        "Idempotency-Key": idempotency_key,
    }
    body = {"name": name, "member_ids": member_ids}
    return httpx.post(API + "/conversations/groups", json=body, headers=headers)


def create_group_id(creator, name, members):
    response = create_group(creator, name, members)
    assert response.status_code == 201, response.text
    return response.json()["id"]


def get_conversations(person, params):
    return httpx.get(API + "/conversations", params=params, headers=person.headers)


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


def get_permissions(conversation_id, person):
    url = INTERNAL + "/conversations/" + conversation_id + "/members/" + person.id + "/permissions"
    return httpx.get(url, headers=service_headers())
