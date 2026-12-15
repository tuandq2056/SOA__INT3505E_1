#!/usr/bin/env node
/**
 * Full E2E flow across Gateway -> Identity -> Social -> Chat (REST + WebSocket).
 * Zero external dependencies (requires Node >= 22 with native fetch & WebSocket).
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 node webchat/apitest/ws/e2e_chat_flow.mjs
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const WS_URL = BASE_URL.replace(/^http/, "ws") + "/ws/v1/chat";

async function rest(method, path, { body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

class WsClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.queue = [];
    this.waiters = [];
    this.ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data));
      if (this.waiters.length > 0) {
        const resolve = this.waiters.shift();
        resolve(frame);
      } else {
        this.queue.push(frame);
      }
    });
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
  }

  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  async recv(timeoutMs = 5000) {
    if (this.queue.length > 0) return this.queue.shift();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onFrame);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket frame after ${timeoutMs}ms`));
      }, timeoutMs);
      const onFrame = (frame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiters.push(onFrame);
    });
  }

  close() {
    this.ws.close();
  }
}

async function authAndSubscribe(token, roomId) {
  const client = new WsClient(WS_URL);
  await client.open();

  const authRid = randomUUID();
  client.send({ type: "session.authenticate", request_id: authRid, access_token: token });
  const ready = await client.recv();
  assert.equal(ready.type, "session.ready", `Expected session.ready, got ${JSON.stringify(ready)}`);
  assert.equal(ready.request_id, authRid);

  const subRid = randomUUID();
  client.send({ type: "conversation.subscribe", request_id: subRid, conversation_id: roomId });
  const sub = await client.recv();
  assert.equal(sub.type, "conversation.subscribed", `Expected subscribed, got ${JSON.stringify(sub)}`);
  assert.equal(sub.request_id, subRid);
  return client;
}

async function main() {
  const tag = randomUUID().replaceAll("-", "").slice(0, 16);
  const users = {
    a: { username: `e2e_a_${tag}`, password: "E2eChatPass123!" },
    b: { username: `e2e_b_${tag}`, password: "E2eChatPass123!" },
    c: { username: `e2e_c_${tag}`, password: "E2eChatPass123!" },
  };

  console.log(`=== E2E Flow against ${BASE_URL} ===`);

  // 1. Register + Login + /users/me + /users/by-username
  for (const key of ["a", "b", "c"]) {
    const creds = { username: users[key].username, password: users[key].password };
    const reg = await rest("POST", "/api/v1/auth/register", { body: creds });
    assert.equal(reg.status, 201, `Register ${key} failed: ${JSON.stringify(reg)}`);
    users[key].id = reg.json.id;

    const login = await rest("POST", "/api/v1/auth/login", { body: creds });
    assert.equal(login.status, 200, `Login ${key} failed: ${JSON.stringify(login)}`);
    users[key].token = login.json.access_token;

    const me = await rest("GET", "/api/v1/users/me", { token: users[key].token });
    assert.equal(me.status, 200);
    assert.equal(me.json.id, users[key].id);
  }
  const lookup = await rest("GET", `/api/v1/users/by-username/${users.b.username.toUpperCase()}`, {
    token: users.a.token,
  });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.json.id, users.b.id);
  console.log("[1/5] Identity (register, login, /users/me, lookup) OK");

  // 2. Friend request + accept + direct conversation
  const fr = await rest("POST", "/api/v1/friend-requests", {
    token: users.a.token,
    body: { recipient_id: users.b.id },
  });
  assert.equal(fr.status, 201, `Friend request failed: ${JSON.stringify(fr)}`);

  const acc = await rest("PATCH", `/api/v1/friend-requests/${fr.json.id}`, {
    token: users.b.token,
    body: { status: "accepted" },
  });
  assert.equal(acc.status, 200);
  assert.equal(acc.json.status, "accepted");

  const forbiddenRoom = await rest("PUT", `/api/v1/conversations/direct/${users.c.id}`, {
    token: users.a.token,
  });
  assert.equal(forbiddenRoom.status, 403);

  const room = await rest("PUT", `/api/v1/conversations/direct/${users.b.id}`, {
    token: users.a.token,
  });
  assert.equal(room.status, 201, `Open direct room failed: ${JSON.stringify(room)}`);
  const roomId = room.json.id;
  console.log(`[2/5] Social (friend request -> accept -> direct room ${roomId}) OK`);

  // 3. WebSocket authenticate, subscribe, send 15 messages, receive realtime, test idempotency replay
  const wsA = await authAndSubscribe(users.a.token, roomId);
  const wsB = await authAndSubscribe(users.b.token, roomId);

  let lastClientMsgId = null;
  let lastText = null;
  for (let seq = 1; seq <= 15; seq++) {
    const rid = randomUUID();
    lastClientMsgId = randomUUID();
    lastText = `Tin nhan E2E so ${seq}`;
    wsA.send({
      type: "message.send",
      request_id: rid,
      conversation_id: roomId,
      client_message_id: lastClientMsgId,
      content: { type: "text", text: lastText },
    });

    // Wait for A's ack (may also receive A's own room fanout before/after ack)
    let ack = null;
    while (!ack) {
      const frame = await wsA.recv();
      if (frame.type === "message.ack" && frame.request_id === rid) ack = frame;
      else if (frame.type === "error") throw new Error(`WS error on send: ${JSON.stringify(frame)}`);
    }
    assert.equal(ack.replayed, false);
    assert.equal(ack.message.seq, seq);

    const pushed = await wsB.recv();
    assert.equal(pushed.type, "message.created");
    assert.equal(pushed.message.id, ack.message.id);
    assert.equal(pushed.message.seq, seq);
  }

  // Reconnect A & resend same client_message_id -> replayed=true
  wsA.close();
  const wsAReconnect = await authAndSubscribe(users.a.token, roomId);
  const retryRid = randomUUID();
  wsAReconnect.send({
    type: "message.send",
    request_id: retryRid,
    conversation_id: roomId,
    client_message_id: lastClientMsgId,
    content: { type: "text", text: lastText },
  });
  const replayAck = await wsAReconnect.recv();
  assert.equal(replayAck.type, "message.ack");
  assert.equal(replayAck.replayed, true);
  assert.equal(replayAck.message.seq, 15);
  wsAReconnect.close();
  wsB.close();
  console.log("[3/5] WebSocket (auth, subscribe, send 15 msgs, B realtime recv, idempotent replay) OK");

  // 4. View & Scroll message history + reconnect backfill
  const p1 = await rest("GET", `/api/v1/conversations/${roomId}/messages?limit=5`, {
    token: users.b.token,
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.has_more, true);
  assert.deepEqual(p1.json.items.map((m) => m.seq), [15, 14, 13, 12, 11]);

  const p2 = await rest("GET", `/api/v1/conversations/${roomId}/messages?limit=5&before_seq=11`, {
    token: users.b.token,
  });
  assert.equal(p2.status, 200);
  assert.equal(p2.json.has_more, true);
  assert.deepEqual(p2.json.items.map((m) => m.seq), [10, 9, 8, 7, 6]);

  const backfill = await rest(
    "GET",
    `/api/v1/conversations/${roomId}/messages?after_seq=10&through_seq=15&limit=30`,
    { token: users.b.token }
  );
  assert.equal(backfill.status, 200);
  assert.deepEqual(backfill.json.items.map((m) => m.seq), [11, 12, 13, 14, 15]);
  console.log("[4/5] Chat REST history (view latest, scroll before_seq, backfill after_seq) OK");

  // 5. Read state
  const rsBefore = await rest("GET", `/api/v1/conversations/${roomId}/read-state`, {
    token: users.b.token,
  });
  assert.equal(rsBefore.status, 200);
  assert.equal(rsBefore.json.unread_text_count, 15);

  // The review profile exercises the deployed model before advancing the reader's marker.
  const summaryPath = `/api/v1/conversations/${roomId}/unread-summary`;
  const verifySummary = process.env.CHECK_UNREAD_SUMMARY === "1";
  if (verifySummary) {
    const summary = await rest("POST", summaryPath, { token: users.b.token });
    assert.equal(summary.status, 200, JSON.stringify(summary.json));
    assert.equal(summary.json.status, "ready");
    assert.ok(summary.json.summary.trim());
    assert.equal(summary.json.source_count, 15);
    assert.equal(summary.json.source_from_seq, 1);
    assert.equal(summary.json.source_to_seq, 15);
    const unchanged = await rest("GET", `/api/v1/conversations/${roomId}/read-state`, { token: users.b.token });
    assert.deepEqual(unchanged.json, rsBefore.json);
  }

  const rsAfter = await rest("PUT", `/api/v1/conversations/${roomId}/read-state`, {
    token: users.b.token,
    body: { through_seq: 15 },
  });
  assert.equal(rsAfter.status, 200);
  assert.equal(rsAfter.json.last_read_seq, 15);
  assert.equal(rsAfter.json.unread_text_count, 0);
  if (verifySummary) {
    const empty = await rest("POST", summaryPath, { token: users.b.token });
    assert.equal(empty.status, 200);
    assert.equal(empty.json.status, "empty");
    assert.equal(empty.json.source_count, 0);
    assert.equal(empty.json.summary, null);
    console.log("Unread summary OK: ready (15 sources, seq 1..15), marker preserved, empty after read");
  }
  console.log("[5/5] Read-state (unread_text_count 15 -> 0) OK");
  console.log("=== ALL E2E CHECKS PASSED ===");
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
