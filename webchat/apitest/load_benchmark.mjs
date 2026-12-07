#!/usr/bin/env node
/**
 * #6 [TST3] Heavy Dataset Seeder (100 conversations x 10,000 messages) & Gateway p95 Benchmark.
 * Zero external npm dependencies (requires Node >= 22 + running Docker Compose stack).
 *
 * Defaults:
 *   LOAD_ROOMS=100, LOAD_MSGS_PER_ROOM=10000 (1,000,000 messages total)
 *   CONCURRENCY=16, MEASURE_OPS=300, MAX_ERROR_RATE=0.01 (< 1%)
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 node webchat/apitest/load_benchmark.mjs
 *   LOAD_ROOMS=10 LOAD_MSGS_PER_ROOM=500 BASE_URL=http://127.0.0.1:18080 node webchat/apitest/load_benchmark.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const WS_URL = BASE_URL.replace(/^http/, "ws") + "/ws/v1/chat";
const COMPOSE_FILE = process.env.COMPOSE_FILE || resolve(SCRIPT_DIR, "../docker-compose.yml");
const COMPOSE_PROJECT = (process.env.COMPOSE_PROJECT || "").trim();
const LOAD_ROOMS = Math.max(1, Number(process.env.LOAD_ROOMS || "100"));
const LOAD_MSGS_PER_ROOM = Math.max(0, Number(process.env.LOAD_MSGS_PER_ROOM || "10000"));
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || "16"));
const MEASURE_OPS = Math.max(10, Number(process.env.MEASURE_OPS || "320"));
const MAX_ERROR_RATE = Number(process.env.MAX_ERROR_RATE || "0.01");
const BENCHMARK_OUT = process.env.BENCHMARK_OUT || "";

const stats = new Map();

function recordMetric(bucket, ms, ok) {
  if (!stats.has(bucket)) {
    stats.set(bucket, { total: 0, failed: 0, latencies: [] });
  }
  const entry = stats.get(bucket);
  entry.total += 1;
  if (!ok) entry.failed += 1;
  entry.latencies.push(ms);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

async function apiCall(bucket, method, path, { body, token, expectedStatus } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const t0 = performance.now();
  try {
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
      json = null;
    }
    const ok = expectedStatus ? expectedStatus.includes(res.status) : res.status < 500;
    if (bucket) recordMetric(bucket, performance.now() - t0, ok);
    return { ok, status: res.status, json, text };
  } catch (err) {
    if (bucket) recordMetric(bucket, performance.now() - t0, false);
    return { ok: false, status: 0, error: err };
  }
}

class WsClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.queue = [];
    this.waiters = [];
    this.ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data));
      if (this.waiters.length > 0) {
        this.waiters.shift()(frame);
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

  async waitFor(predicate, timeoutMs = 10000) {
    const idx = this.queue.findIndex(predicate);
    if (idx >= 0) return this.queue.splice(idx, 1)[0];
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(check);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`WS timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const check = (frame) => {
        if (predicate(frame)) {
          clearTimeout(timer);
          resolve(frame);
        } else {
          this.waiters.push(check);
        }
      };
      this.waiters.push(check);
    });
  }

  close() {
    this.ws.close();
  }
}

async function seedUsersAndConversations(tag) {
  const password = "password123";
  const hubCreds = { username: `bench_hub_${tag}`, password };
  const hubReg = await apiCall(null, "POST", "/api/v1/auth/register", {
    body: hubCreds,
    expectedStatus: [201],
  });
  assert.equal(hubReg.status, 201, `Hub register failed: ${hubReg.text}`);

  const hubLogin = await apiCall(null, "POST", "/api/v1/auth/login", {
    body: hubCreds,
    expectedStatus: [200],
  });
  assert.equal(hubLogin.status, 200);

  const hub = {
    id: hubReg.json.id,
    username: hubCreds.username,
    password,
    token: hubLogin.json.access_token,
    refreshToken: hubLogin.json.refresh_token,
  };

  const rooms = [];
  // Create peers and rooms in bounded batches to respect connection pools
  const batchSize = 10;
  for (let start = 0; start < LOAD_ROOMS; start += batchSize) {
    const slice = Array.from(
      { length: Math.min(batchSize, LOAD_ROOMS - start) },
      (_, idx) => start + idx
    );
    const created = await Promise.all(
      slice.map(async (i) => {
        const creds = { username: `bench_${tag}_${i}`, password };
        const reg = await apiCall(null, "POST", "/api/v1/auth/register", {
          body: creds,
          expectedStatus: [201],
        });
        assert.equal(reg.status, 201, `Peer ${i} register failed: ${reg.text}`);

        const login = await apiCall(null, "POST", "/api/v1/auth/login", {
          body: creds,
          expectedStatus: [200],
        });
        assert.equal(login.status, 200);

        const fr = await apiCall(null, "POST", "/api/v1/friend-requests", {
          token: hub.token,
          body: { recipient_id: reg.json.id },
          expectedStatus: [201],
        });
        assert.equal(fr.status, 201);

        const acc = await apiCall(null, "PATCH", `/api/v1/friend-requests/${fr.json.id}`, {
          token: login.json.access_token,
          body: { status: "accepted" },
          expectedStatus: [200],
        });
        assert.equal(acc.status, 200);

        const room = await apiCall(null, "PUT", `/api/v1/conversations/direct/${reg.json.id}`, {
          token: hub.token,
          expectedStatus: [201],
        });
        assert.equal(room.status, 201);

        return {
          roomId: room.json.id,
          peerId: reg.json.id,
          peerUsername: creds.username,
          peerToken: login.json.access_token,
        };
      })
    );
    rooms.push(...created);
  }

  return { hub, rooms };
}

function bulkSeedMessagesSql(hub, rooms) {
  if (LOAD_MSGS_PER_ROOM <= 0) return;
  const statements = ["BEGIN;"];
  for (const room of rooms) {
    statements.push(
      `INSERT INTO chat.conversation_counter(conversation_id, last_seq) ` +
        `VALUES ('${room.roomId}'::uuid, ${LOAD_MSGS_PER_ROOM}) ` +
        `ON CONFLICT (conversation_id) DO UPDATE SET last_seq = EXCLUDED.last_seq;`
    );
    statements.push(
      `INSERT INTO chat.messages(id, conversation_id, seq, sender_id, sender_username, client_message_id, created_at, content) ` +
        `SELECT md5('${room.roomId}:msg:' || g)::uuid, ` +
        `'${room.roomId}'::uuid, g, ` +
        `CASE WHEN g % 2 = 0 THEN '${hub.id}'::uuid ELSE '${room.peerId}'::uuid END, ` +
        `CASE WHEN g % 2 = 0 THEN '${hub.username}' ELSE '${room.peerUsername}' END, ` +
        `md5('${room.roomId}:cid:' || g)::uuid, ` +
        `now() - ((${LOAD_MSGS_PER_ROOM} - g) * interval '1 second'), ` +
        `json_build_object('type', 'text', 'text', 'Benchmark message #' || g)::json ` +
        `FROM generate_series(1, ${LOAD_MSGS_PER_ROOM}) AS g;`
    );
  }
  statements.push("COMMIT;");

  const composeArgs = ["compose"];
  if (COMPOSE_PROJECT) composeArgs.push("-p", COMPOSE_PROJECT);
  composeArgs.push(
    "-f",
    COMPOSE_FILE,
    "exec",
    "-T",
    "chat-db",
    "psql",
    "-U",
    "chat",
    "-d",
    "chat",
    "-v",
    "ON_ERROR_STOP=1"
  );

  execFileSync("docker", composeArgs, {
    input: statements.join("\n"),
    stdio: ["pipe", "inherit", "inherit"],
  });
}

async function runBenchmarkWorkload(hub, rooms) {
  // Maintain 1 authenticated WS connection on first few rooms to measure live WS send p95
  const wsRoom = rooms[0];
  const ws = new WsClient(WS_URL);
  await ws.open();
  const authRid = randomUUID();
  ws.send({ type: "session.authenticate", request_id: authRid, access_token: hub.token });
  await ws.waitFor((f) => f.request_id === authRid && f.type === "session.ready");
  const subRid = randomUUID();
  ws.send({ type: "conversation.subscribe", request_id: subRid, conversation_id: wsRoom.roomId });
  await ws.waitFor((f) => f.request_id === subRid && f.type === "conversation.subscribed");

  try {
    let nextOp = 0;
    const workers = Array.from({ length: CONCURRENCY }, async (_, workerId) => {
      while (true) {
        const opIndex = nextOp++;
        if (opIndex >= MEASURE_OPS) break;

        const room = rooms[opIndex % rooms.length];
        const kind = opIndex % 6;

        if (kind === 0) {
          await apiCall("identity.me", "GET", "/api/v1/users/me", {
            token: hub.token,
            expectedStatus: [200],
          });
        } else if (kind === 1) {
          await apiCall(
            "identity.lookup",
            "GET",
            `/api/v1/users/by-username/${room.peerUsername}`,
            { token: hub.token, expectedStatus: [200] }
          );
        } else if (kind === 2) {
          await apiCall("social.conversations", "GET", "/api/v1/conversations?limit=30", {
            token: hub.token,
            expectedStatus: [200],
          });
        } else if (kind === 3) {
          await apiCall(
            "chat.history_latest",
            "GET",
            `/api/v1/conversations/${room.roomId}/messages?limit=30`,
            { token: hub.token, expectedStatus: [200] }
          );
        } else if (kind === 4) {
          const midSeq = Math.max(2, Math.floor(LOAD_MSGS_PER_ROOM / 2));
          await apiCall(
            "chat.history_deep_scroll",
            "GET",
            `/api/v1/conversations/${room.roomId}/messages?before_seq=${midSeq}&limit=30`,
            { token: hub.token, expectedStatus: [200] }
          );
        } else {
          // Single-socket WS send serialized cleanly per worker=0 or REST read-state update
          if (workerId === 0) {
            const rid = randomUUID();
            const t0 = performance.now();
            ws.send({
              type: "message.send",
              request_id: rid,
              conversation_id: wsRoom.roomId,
              client_message_id: randomUUID(),
              content: { type: "text", text: `bench live ${opIndex}` },
            });
            const ack = await ws.waitFor((f) => f.request_id === rid && f.type === "message.ack");
            recordMetric("chat.ws_send_ack", performance.now() - t0, ack.type === "message.ack");
          } else {
            await apiCall(
              "chat.read_state",
              "PUT",
              `/api/v1/conversations/${room.roomId}/read-state`,
              {
                token: room.peerToken,
                body: { last_read_seq: LOAD_MSGS_PER_ROOM },
                expectedStatus: [200],
              }
            );
          }
        }
      }
    });

    await Promise.all(workers);

    // Measure one explicit Identity login + refresh rotation cycle
    const loginRes = await apiCall("identity.login", "POST", "/api/v1/auth/login", {
      body: { username: hub.username, password: hub.password },
      expectedStatus: [200],
    });
    if (loginRes.json?.refresh_token) {
      await apiCall("identity.refresh", "POST", "/api/v1/auth/refresh", {
        body: { refresh_token: loginRes.json.refresh_token },
        expectedStatus: [200],
      });
    }
  } finally {
    ws.close();
  }
}

async function main() {
  const started = performance.now();
  const tag = Date.now().toString(36).slice(-5);

  console.log(
    `=== #6 [TST3] Benchmark (${LOAD_ROOMS} rooms x ${LOAD_MSGS_PER_ROOM} msgs = ${
      LOAD_ROOMS * LOAD_MSGS_PER_ROOM
    } total msgs) ===`
  );

  const tSetup = performance.now();
  const { hub, rooms } = await seedUsersAndConversations(tag);
  console.log(`[1/3] Created ${rooms.length} direct conversations via Gateway in ${((performance.now() - tSetup) / 1000).toFixed(1)}s`);

  const tSql = performance.now();
  bulkSeedMessagesSql(hub, rooms);
  console.log(
    `[2/3] Seeded ${LOAD_ROOMS * LOAD_MSGS_PER_ROOM} messages into chat-db in ${(
      (performance.now() - tSql) /
      1000
    ).toFixed(1)}s`
  );

  await runBenchmarkWorkload(hub, rooms);

  let totalOps = 0;
  let totalFailed = 0;
  const report = {
    rooms: LOAD_ROOMS,
    messages_per_room: LOAD_MSGS_PER_ROOM,
    total_messages: LOAD_ROOMS * LOAD_MSGS_PER_ROOM,
    concurrency: CONCURRENCY,
    buckets: {},
  };

  console.log("[3/3] Latency summary (ms):");
  for (const [bucket, entry] of [...stats.entries()].sort()) {
    totalOps += entry.total;
    totalFailed += entry.failed;
    const sorted = [...entry.latencies].sort((a, b) => a - b);
    const p50 = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    const p99 = percentile(sorted, 0.99);
    const max = sorted.at(-1) || 0;
    report.buckets[bucket] = {
      total: entry.total,
      failed: entry.failed,
      p50_ms: Number(p50.toFixed(1)),
      p95_ms: Number(p95.toFixed(1)),
      p99_ms: Number(p99.toFixed(1)),
      max_ms: Number(max.toFixed(1)),
    };
    console.log(
      `  - ${bucket.padEnd(26)} n=${String(entry.total).padEnd(4)} fail=${entry.failed} ` +
        `p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms max=${max.toFixed(1)}ms`
    );
  }

  const errorRate = totalOps === 0 ? 1 : totalFailed / totalOps;
  report.total_ops = totalOps;
  report.failed_ops = totalFailed;
  report.error_rate = Number(errorRate.toFixed(4));
  report.elapsed_s = Number(((performance.now() - started) / 1000).toFixed(2));

  if (BENCHMARK_OUT) {
    writeFileSync(BENCHMARK_OUT, JSON.stringify(report, null, 2));
    console.log(`Saved benchmark report to ${BENCHMARK_OUT}`);
  }

  console.log(
    `Total ops=${totalOps} failed=${totalFailed} error_rate=${(errorRate * 100).toFixed(2)}% elapsed=${report.elapsed_s}s`
  );
  assert.ok(
    errorRate < MAX_ERROR_RATE,
    `Benchmark error rate ${(errorRate * 100).toFixed(2)}% exceeded ${(MAX_ERROR_RATE * 100).toFixed(2)}%`
  );
}

main().catch((err) => {
  console.error("BENCHMARK FAILED:", err);
  process.exit(1);
});
