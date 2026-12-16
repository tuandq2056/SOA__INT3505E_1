"""Locust load & latency (p50/p95/p99) test suite for WebChat SOA via Nginx Gateway.

Supports two scopes via LOCUST_SCOPE:
  - all (default): Identity + Social + Chat REST + Chat WebSocket (/ws/v1/chat)
  - identity: Identity-only endpoints (/auth/*, /users/me, /v2/users/me, /users/by-username)

Optional SLO enforcement via env vars (enforced on headless/exit):
  - LOCUST_MAX_ERROR_RATE (default: 0.01 = 1%)
  - LOCUST_MAX_P95_MS     (default: 0 = disabled unless set, e.g. 500)
  - LOCUST_MAX_P99_MS     (default: 0 = disabled unless set, e.g. 1200)
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from contextlib import suppress

from locust import HttpUser, LoadTestShape, between, events, task

try:
    import websocket  # type: ignore[import-untyped]

    _WS_ERRORS: tuple[type[BaseException], ...] = (
        OSError,
        TimeoutError,
        ValueError,
        RuntimeError,
        websocket.WebSocketException,
    )
except ImportError:
    websocket = None
    _WS_ERRORS = (OSError, TimeoutError, ValueError, RuntimeError)

LOCUST_SCOPE = os.getenv("LOCUST_SCOPE", "all").strip().lower()
LOCUST_TEST_TYPE = os.getenv("LOCUST_TEST_TYPE", "").strip().lower()
WAIT_MIN = float(os.getenv("LOCUST_WAIT_MIN", "0.2"))
WAIT_MAX = float(os.getenv("LOCUST_WAIT_MAX", "0.8"))
MAX_ERROR_RATE = float(os.getenv("LOCUST_MAX_ERROR_RATE", "0.01"))
MAX_P95_MS = float(os.getenv("LOCUST_MAX_P95_MS", "0"))
MAX_P99_MS = float(os.getenv("LOCUST_MAX_P99_MS", "0"))

_USER_LOCK = threading.Lock()
_USER_SEQ = 0
_ANCHOR_USER: dict[str, str] | None = None


def _next_username(prefix: str = "locust") -> str:
    global _USER_SEQ
    with _USER_LOCK:
        _USER_SEQ += 1
        seq = _USER_SEQ
    suffix = uuid.uuid4().hex[:6]
    return f"{prefix}_{seq}_{suffix}"[:32]


def _ws_url_from_host(host: str) -> str:
    base = host.rstrip("/")
    if base.startswith("https://"):
        return "wss://" + base[len("https://") :] + "/ws/v1/chat"
    if base.startswith("http://"):
        return "ws://" + base[len("http://") :] + "/ws/v1/chat"
    return f"ws://{base}/ws/v1/chat"


class WebChatUser(HttpUser):
    """Simulates an authenticated WebChat user exercising Identity, Social, and Chat."""

    wait_time = between(WAIT_MIN, WAIT_MAX)

    def on_start(self) -> None:
        self.username = _next_username()
        self.password = "LocustPass123!"
        self.user_id = ""
        self.access_token = ""
        self.refresh_token = ""
        self.conversation_id = ""
        self.latest_seq = 0
        self.peer_username = self.username
        self._auth_lock = threading.Lock()
        self._ws = None

        self._register_and_login()
        if LOCUST_SCOPE == "all":
            self._setup_social_and_room()

    def on_stop(self) -> None:
        self._close_ws()

    def _auth_headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.access_token}"}

    def _register_and_login(self) -> None:
        reg = self.client.post(
            "/api/v1/auth/register",
            json={"username": self.username, "password": self.password},
            name="identity.register",
        )
        if reg.status_code != 201:
            raise RuntimeError(f"Register failed ({reg.status_code}): {reg.text[:200]}")
        self.user_id = reg.json()["id"]

        login = self.client.post(
            "/api/v1/auth/login",
            json={"username": self.username, "password": self.password},
            name="identity.login",
        )
        if login.status_code != 200:
            raise RuntimeError(f"Login failed ({login.status_code}): {login.text[:200]}")
        tokens = login.json()
        self.access_token = tokens["access_token"]
        self.refresh_token = tokens["refresh_token"]

    def _setup_social_and_room(self) -> None:
        global _ANCHOR_USER
        with _USER_LOCK:
            if _ANCHOR_USER is None:
                _ANCHOR_USER = {
                    "id": self.user_id,
                    "username": self.username,
                    "access_token": self.access_token,
                }
                return
            anchor = dict(_ANCHOR_USER)

        self.peer_username = anchor["username"]
        fr = self.client.post(
            "/api/v1/friend-requests",
            headers=self._auth_headers(),
            json={"recipient_id": anchor["id"]},
            name="social.friend_request_send",
        )
        if fr.status_code not in (200, 201):
            return
        req_id = fr.json().get("id")
        if not req_id:
            return

        self.client.patch(
            f"/api/v1/friend-requests/{req_id}",
            headers={"Authorization": f"Bearer {anchor['access_token']}"},
            json={"status": "accepted"},
            name="social.friend_request_accept",
        )
        room = self.client.put(
            f"/api/v1/conversations/direct/{anchor['id']}",
            headers=self._auth_headers(),
            name="social.open_direct",
        )
        if room.status_code in (200, 201):
            self.conversation_id = room.json().get("id", "")

    def _ensure_ws_ready(self) -> bool:
        if websocket is None or not self.conversation_id or not self.host:
            return False
        if self._ws is not None:
            return True
        ws_url = _ws_url_from_host(self.host)
        t0 = time.perf_counter()
        try:
            ws = websocket.create_connection(ws_url, timeout=5.0)
            auth_rid = str(uuid.uuid4())
            ws.send(
                json.dumps(
                    {
                        "type": "session.authenticate",
                        "request_id": auth_rid,
                        "access_token": self.access_token,
                    }
                )
            )
            auth_ack = json.loads(ws.recv())
            if auth_ack.get("type") != "session.ready":
                raise RuntimeError(f"WS auth rejected: {auth_ack}")

            sub_rid = str(uuid.uuid4())
            ws.send(
                json.dumps(
                    {
                        "type": "conversation.subscribe",
                        "request_id": sub_rid,
                        "conversation_id": self.conversation_id,
                    }
                )
            )
            sub_ack = json.loads(ws.recv())
            if sub_ack.get("type") != "conversation.subscribed":
                raise RuntimeError(f"WS subscribe rejected: {sub_ack}")

            self._ws = ws
            events.request.fire(
                request_type="WS",
                name="chat.ws_connect_subscribe",
                response_time=(time.perf_counter() - t0) * 1000.0,
                response_length=0,
                exception=None,
            )
            return True
        except _WS_ERRORS as exc:
            events.request.fire(
                request_type="WS",
                name="chat.ws_connect_subscribe",
                response_time=(time.perf_counter() - t0) * 1000.0,
                response_length=0,
                exception=exc,
            )
            self._close_ws()
            return False

    def _close_ws(self) -> None:
        if self._ws is not None:
            with suppress(*_WS_ERRORS):
                self._ws.close()
            self._ws = None

    # ---- Identity tasks -------------------------------------------------

    @task(4)
    def get_me_v2(self) -> None:
        if not self.access_token:
            return
        self.client.get("/api/v2/users/me", headers=self._auth_headers(), name="identity.me_v2")

    @task(2)
    def get_me_v1(self) -> None:
        if not self.access_token:
            return
        self.client.get("/api/v1/users/me", headers=self._auth_headers(), name="identity.me_v1")

    @task(3)
    def lookup_username(self) -> None:
        if not self.access_token:
            return
        self.client.get(
            f"/api/v1/users/by-username/{self.peer_username}",
            headers=self._auth_headers(),
            name="identity.lookup",
        )

    @task(1)
    def refresh_session(self) -> None:
        if not self.refresh_token:
            return
        with self._auth_lock:
            res = self.client.post(
                "/api/v1/auth/refresh",
                json={"refresh_token": self.refresh_token},
                name="identity.refresh",
            )
            if res.status_code == 200:
                data = res.json()
                self.access_token = data["access_token"]
                if data.get("refresh_token"):
                    self.refresh_token = data["refresh_token"]

    # ---- Social tasks (active when LOCUST_SCOPE=all) --------------------

    @task(3)
    def list_conversations(self) -> None:
        if LOCUST_SCOPE != "all":
            return
        self.client.get(
            "/api/v1/conversations?limit=30",
            headers=self._auth_headers(),
            name="social.conversations",
        )

    @task(2)
    def list_friends(self) -> None:
        if LOCUST_SCOPE != "all":
            return
        self.client.get(
            "/api/v1/friends?limit=30",
            headers=self._auth_headers(),
            name="social.friends",
        )

    @task(1)
    def list_members(self) -> None:
        if LOCUST_SCOPE != "all" or not self.conversation_id:
            return
        self.client.get(
            f"/api/v1/conversations/{self.conversation_id}/members?limit=30",
            headers=self._auth_headers(),
            name="social.members",
        )

    # ---- Chat REST & WebSocket tasks (active when LOCUST_SCOPE=all) -----

    @task(4)
    def chat_history_latest(self) -> None:
        if LOCUST_SCOPE != "all" or not self.conversation_id:
            return
        res = self.client.get(
            f"/api/v1/conversations/{self.conversation_id}/messages?limit=30",
            headers=self._auth_headers(),
            name="chat.history_latest",
        )
        if res.status_code == 200:
            items = res.json().get("items") or []
            if items:
                self.latest_seq = max(self.latest_seq, max(int(m["seq"]) for m in items))

    @task(2)
    def chat_search_messages(self) -> None:
        if LOCUST_SCOPE != "all" or not self.conversation_id:
            return
        self.client.get(
            f"/api/v1/conversations/{self.conversation_id}/messages/search?q=locust&limit=20",
            headers=self._auth_headers(),
            name="chat.search",
        )

    @task(2)
    def chat_read_state(self) -> None:
        if LOCUST_SCOPE != "all" or not self.conversation_id:
            return
        self.client.get(
            f"/api/v1/conversations/{self.conversation_id}/read-state",
            headers=self._auth_headers(),
            name="chat.read_state_get",
        )
        if self.latest_seq > 0:
            self.client.put(
                f"/api/v1/conversations/{self.conversation_id}/read-state",
                headers=self._auth_headers(),
                json={"through_seq": self.latest_seq},
                name="chat.read_state_put",
            )

    @task(2)
    def chat_ws_send_message(self) -> None:
        if LOCUST_SCOPE != "all" or not self._ensure_ws_ready():
            return
        rid = str(uuid.uuid4())
        payload = {
            "type": "message.send",
            "request_id": rid,
            "conversation_id": self.conversation_id,
            "client_message_id": str(uuid.uuid4()),
            "content": {"type": "text", "text": f"locust msg {rid[:8]}"},
        }
        t0 = time.perf_counter()
        try:
            assert self._ws is not None
            self._ws.send(json.dumps(payload))
            deadline = time.perf_counter() + 5.0
            ack_frame = None
            while time.perf_counter() < deadline:
                raw = self._ws.recv()
                frame = json.loads(raw)
                if frame.get("request_id") == rid and frame.get("type") == "message.ack":
                    ack_frame = frame
                    break
                if frame.get("request_id") == rid and frame.get("type") == "error":
                    raise RuntimeError(f"WS send error: {frame}")
            if ack_frame is None:
                raise TimeoutError("Timed out waiting for message.ack")
            seq = int(ack_frame.get("seq", 0))
            self.latest_seq = max(self.latest_seq, seq)
            events.request.fire(
                request_type="WS",
                name="chat.ws_send_ack",
                response_time=(time.perf_counter() - t0) * 1000.0,
                response_length=len(json.dumps(ack_frame)),
                exception=None,
            )
        except _WS_ERRORS as exc:
            events.request.fire(
                request_type="WS",
                name="chat.ws_send_ack",
                response_time=(time.perf_counter() - t0) * 1000.0,
                response_length=0,
                exception=exc,
            )
            self._close_ws()


@events.quitting.add_listener
def _enforce_p95_p99_slos(environment, **kwargs) -> None:
    total = environment.stats.total
    if total.num_requests == 0:
        return

    p50 = total.get_response_time_percentile(0.50)
    p95 = total.get_response_time_percentile(0.95)
    p99 = total.get_response_time_percentile(0.99)
    fail_ratio = total.fail_ratio

    print("\n=== LOCUST PERCENTILE SUMMARY (p50 / p95 / p99) ===")
    for (_method, _name), entry in sorted(environment.stats.entries.items()):
        print(
            f"  - {entry.method:4s} {entry.name:28s} reqs={entry.num_requests:5d} "
            f"fail={entry.num_failures:3d} p50={entry.get_response_time_percentile(0.50):6.1f}ms "
            f"p95={entry.get_response_time_percentile(0.95):6.1f}ms "
            f"p99={entry.get_response_time_percentile(0.99):6.1f}ms max={entry.max_response_time:6.1f}ms"
        )
    print(
        f"TOTAL reqs={total.num_requests} fail={total.num_failures} "
        f"fail_rate={fail_ratio * 100:.2f}% rps={total.total_rps:.1f} "
        f"p50={p50:.1f}ms p95={p95:.1f}ms p99={p99:.1f}ms"
    )

    if fail_ratio > MAX_ERROR_RATE:
        print(f"SLO FAILED: error rate {fail_ratio * 100:.2f}% > {MAX_ERROR_RATE * 100:.2f}%")
        environment.process_exit_code = 1
    elif MAX_P95_MS > 0 and p95 > MAX_P95_MS:
        print(f"SLO FAILED: p95 {p95:.1f}ms > {MAX_P95_MS:.1f}ms")
        environment.process_exit_code = 1
    elif MAX_P99_MS > 0 and p99 > MAX_P99_MS:
        print(f"SLO FAILED: p99 {p99:.1f}ms > {MAX_P99_MS:.1f}ms")
        environment.process_exit_code = 1


if LOCUST_TEST_TYPE in {"stress", "spike", "breakpoint"}:

    class WebChatLoadShape(LoadTestShape):
        """Step-ramp for stress, sudden burst+recovery for spike, and ceiling finder for breakpoint."""

        _STRESS_STAGES = (
            (6.0, 60, 30),
            (16.0, 180, 60),
            (28.0, 320, 80),
            (40.0, 420, 100),
        )
        _SPIKE_STAGES = (
            (6.0, 10, 10),
            (16.0, 500, 250),
            (28.0, 10, 500),
        )
        _BREAKPOINT_STAGES = (
            (6.0, 60, 30),
            (12.0, 160, 80),
            (18.0, 280, 120),
            (25.0, 400, 150),
            (32.0, 550, 180),
            (40.0, 700, 200),
            (47.0, 850, 200),
        )

        def tick(self) -> tuple[int, float] | None:
            run_time = self.get_run_time()
            if LOCUST_TEST_TYPE == "stress":
                stages = self._STRESS_STAGES
            elif LOCUST_TEST_TYPE == "spike":
                stages = self._SPIKE_STAGES
            else:
                stages = self._BREAKPOINT_STAGES
            for duration, users, spawn_rate in stages:
                if run_time < duration:
                    return users, float(spawn_rate)
            return None

