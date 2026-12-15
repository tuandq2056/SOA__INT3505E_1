#!/usr/bin/env node
/**
 * Gateway + Identity smoke load test & X-Request-ID verification.
 * Zero external dependencies (requires Node >= 22 with native fetch).
 *
 * Scoped strictly to Infrastructure (Gateway, containerized web) and Identity
 * (register, login, refresh rotation, logout/revoke, /users/me, lookup).
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 node webchat/apitest/load_smoke.mjs
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const WEB_URL = (process.env.WEB_URL || "").replace(/\/+$/, "");
const WORKERS = Math.max(1, Number(process.env.LOAD_WORKERS || "10"));
const MAX_ERROR_RATE = Number(process.env.MAX_ERROR_RATE || "0.01");

const metrics = {
  total: 0,
  failed: 0,
  latenciesMs: [],
};

function record(ms, ok) {
  metrics.total += 1;
  if (!ok) metrics.failed += 1;
  metrics.latenciesMs.push(ms);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

async function timedFetch(url, options = {}) {
  const start = performance.now();
  try {
    const res = await fetch(url, options);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: true, status: res.status, headers: res.headers, json, text, ms: performance.now() - start };
  } catch (err) {
    return { ok: false, status: 0, error: err, ms: performance.now() - start };
  }
}

async function rest(method, path, { body, token, requestId, expectedStatus } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (requestId) headers["X-Request-ID"] = requestId;

  const res = await timedFetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ok = res.ok && (expectedStatus ? expectedStatus.includes(res.status) : res.status < 500);
  record(res.ms, ok);
  if (!ok) {
    console.error(`[load] FAIL ${method} ${path} -> status=${res.status}`, res.error || res.text?.slice(0, 200));
  }
  return res;
}

async function verifyGatewayIdentityTracing() {
  const rid = randomUUID();
  const res = await rest("GET", "/api/v1/users/me", { requestId: rid, expectedStatus: [401] });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-request-id"), rid, "Gateway -> Identity header X-Request-ID mismatch");
  assert.equal(res.json?.request_id, rid, "Gateway -> Identity body.request_id mismatch");
  assert.equal(res.json?.error?.code, "UNAUTHENTICATED");

  const internal = await rest("GET", "/internal/v1/users/" + randomUUID(), { expectedStatus: [404] });
  assert.equal(internal.status, 404, "Gateway must block /internal/v1/");
  console.log("[load 2/4] Gateway X-Request-ID & /internal block check OK");
}

async function verifyContainerizedWeb() {
  if (!WEB_URL) return;
  const health = await timedFetch(`${WEB_URL}/healthz`);
  record(health.ms, health.ok && health.status === 200);
  assert.equal(health.status, 200, `web /healthz failed: ${health.status}`);

  const html = await timedFetch(`${WEB_URL}/`);
  record(html.ms, html.ok && html.status === 200 && html.text.includes("<html"));
  assert.equal(html.status, 200, `web / failed: ${html.status}`);

  const rid = randomUUID();
  const proxied = await timedFetch(`${WEB_URL}/api/v1/users/me`, {
    headers: { "X-Request-ID": rid },
  });
  record(proxied.ms, proxied.ok && proxied.status === 401 && proxied.json?.request_id === rid);
  assert.equal(proxied.status, 401, `web /api proxy failed: ${proxied.status}`);
  assert.equal(proxied.headers.get("x-request-id"), rid);
  console.log(`[load] Containerized web proxy (${WEB_URL}) OK`);
}

async function runIdentitySessionFlow(idx, tag) {
  const creds = { username: `load_id_${tag}_${idx}`, password: "LoadPass123!" };

  const reg = await rest("POST", "/api/v1/auth/register", { body: creds, expectedStatus: [201] });
  assert.equal(reg.status, 201);

  const login = await rest("POST", "/api/v1/auth/login", { body: creds, expectedStatus: [200] });
  assert.equal(login.status, 200);
  assert.ok(login.json.refresh_token);

  const me = await rest("GET", "/api/v1/users/me", {
    token: login.json.access_token,
    expectedStatus: [200],
  });
  assert.equal(me.status, 200);

  const lookup = await rest("GET", `/api/v1/users/by-username/${creds.username.toUpperCase()}`, {
    token: login.json.access_token,
    expectedStatus: [200],
  });
  assert.equal(lookup.status, 200);

  const ref = await rest("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: login.json.refresh_token },
    expectedStatus: [200],
  });
  assert.equal(ref.status, 200);
  assert.notEqual(ref.json.refresh_token, login.json.refresh_token);

  // Reuse old refresh token -> 401 and family revoked
  const reuse = await rest("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: login.json.refresh_token },
    expectedStatus: [401],
  });
  assert.equal(reuse.status, 401);

  const login2 = await rest("POST", "/api/v1/auth/login", { body: creds, expectedStatus: [200] });
  const logout = await rest("POST", "/api/v1/auth/logout", {
    body: { refresh_token: login2.json.refresh_token },
    expectedStatus: [204],
  });
  assert.equal(logout.status, 204);

  const revAll = await rest("POST", "/api/v1/auth/revoke", {
    token: login2.json.access_token,
    body: { revoke_all: true },
    expectedStatus: [200],
  });
  assert.equal(revAll.status, 200);
}

async function main() {
  const started = performance.now();
  const tag = Date.now().toString(36).slice(-5);

  console.log(`=== Identity & Gateway Load Smoke (${WORKERS} concurrent sessions) against ${BASE_URL} ===`);

  await Promise.all(
    Array.from({ length: 40 }, () => rest("GET", "/healthz", { expectedStatus: [200] }))
  );
  console.log("[load 1/4] 40 concurrent GET /healthz OK");

  await verifyGatewayIdentityTracing();
  await verifyContainerizedWeb();

  await Promise.all(Array.from({ length: WORKERS }, (_, idx) => runIdentitySessionFlow(idx, tag)));
  console.log(`[load 3/4] ${WORKERS} concurrent Identity register/login/refresh/revoke flows OK`);

  const sorted = [...metrics.latenciesMs].sort((a, b) => a - b);
  const errorRate = metrics.total === 0 ? 1 : metrics.failed / metrics.total;
  const elapsedSec = (performance.now() - started) / 1000;
  const rps = (metrics.total / Math.max(elapsedSec, 0.001)).toFixed(1);

  console.log(
    `[load 4/4] total=${metrics.total} failed=${metrics.failed} error_rate=${(errorRate * 100).toFixed(2)}% ` +
      `p50=${percentile(sorted, 0.5).toFixed(1)}ms p95=${percentile(sorted, 0.95).toFixed(1)}ms ` +
      `max=${(sorted.at(-1) || 0).toFixed(1)}ms throughput=${rps} ops/s`
  );

  assert.ok(
    errorRate < MAX_ERROR_RATE,
    `Load smoke error rate ${(errorRate * 100).toFixed(2)}% exceeded limit ${(MAX_ERROR_RATE * 100).toFixed(2)}%`
  );
}

main().catch((err) => {
  console.error("LOAD SMOKE FAILED:", err);
  process.exit(1);
});
