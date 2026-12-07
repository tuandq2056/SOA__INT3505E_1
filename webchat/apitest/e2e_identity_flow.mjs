#!/usr/bin/env node
/**
 * Comprehensive Black-Box E2E Suite for Gateway + Identity Service.
 * Zero external dependencies (requires Node >= 22 with native fetch).
 *
 * Covers:
 * - Gateway routing, /internal/* blocking (404), X-Request-ID echo & 32-hex/invalid normalization
 * - Register, case-insensitive username collision, Unicode/whitespace password fidelity
 * - Login, /users/me, /users/by-username, Google OAuth 501 disabled
 * - Multi-session refresh token rotation, reuse detection (family revocation),
 *   cross-user revoke isolation, idempotent logout, and revoke_all
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 node webchat/apitest/e2e_identity_flow.mjs
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function req(method, path, { body, token, requestId } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (requestId !== undefined) headers["X-Request-ID"] = requestId;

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
  return { status: res.status, headers: res.headers, json };
}

async function main() {
  const tag = Date.now().toString(36).slice(-6);
  console.log(`=== Identity + Gateway Black-Box E2E against ${BASE_URL} ===`);

  // 1. Gateway health, /internal/* protection & X-Request-ID handling
  const health = await req("GET", "/healthz");
  assert.equal(health.status, 200);
  assert.equal(health.json?.status, "ok");

  const blocked = await req("GET", `/internal/v1/users/${randomUUID()}`);
  assert.equal(blocked.status, 404, "Gateway must never expose /internal/");

  const validRid = randomUUID();
  const echoRes = await req("GET", "/api/v1/users/me", { requestId: validRid });
  assert.equal(echoRes.status, 401);
  assert.equal(echoRes.headers.get("x-request-id"), validRid);
  assert.equal(echoRes.json?.request_id, validRid);

  const invalidRidRes = await req("GET", "/api/v1/users/me", { requestId: "bad-header-value" });
  assert.equal(invalidRidRes.status, 401);
  const normalizedRid = invalidRidRes.headers.get("x-request-id");
  assert.match(normalizedRid || "", UUID_RE);
  assert.equal(invalidRidRes.json?.request_id, normalizedRid);
  console.log("[1/5] Gateway /healthz, /internal block & X-Request-ID tracing OK");

  // 2. Register, case-insensitive collision, Unicode + whitespace password fidelity
  const username = `Id_E2E_${tag}`;
  const passwordWithSpaces = ` 😀secret_${tag} `;
  const reg = await req("POST", "/api/v1/auth/register", {
    body: { username, password: passwordWithSpaces },
  });
  assert.equal(reg.status, 201, `Register failed: ${JSON.stringify(reg.json)}`);
  assert.equal(reg.json.username, username.toLowerCase());
  assert.match(reg.json.id, UUID_RE);

  const dup = await req("POST", "/api/v1/auth/register", {
    body: { username: username.toUpperCase(), password: passwordWithSpaces },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json?.error?.code, "USERNAME_TAKEN");

  // Trimmed password must fail -> proves whitespace was preserved
  const trimmedLogin = await req("POST", "/api/v1/auth/login", {
    body: { username, password: passwordWithSpaces.trim() },
  });
  assert.equal(trimmedLogin.status, 401);
  assert.equal(trimmedLogin.json?.error?.code, "INVALID_CREDENTIALS");

  // Google OAuth disabled spec
  assert.equal((await req("GET", "/api/v1/auth/google/start")).status, 501);
  assert.equal((await req("POST", "/api/v1/auth/google/exchange", { body: {} })).status, 501);
  console.log("[2/5] Registration, collision, password fidelity & Google 501 OK");

  // 3. Multi-session Login + Refresh Token Rotation + Reuse Detection
  const sessionA1 = await req("POST", "/api/v1/auth/login", {
    body: { username: username.toLowerCase(), password: passwordWithSpaces },
  });
  const sessionB1 = await req("POST", "/api/v1/auth/login", {
    body: { username: username.toUpperCase(), password: passwordWithSpaces },
  });
  assert.equal(sessionA1.status, 200);
  assert.equal(sessionB1.status, 200);
  assert.ok(sessionA1.json.refresh_token);
  assert.ok(sessionB1.json.refresh_token);
  assert.notEqual(sessionA1.json.refresh_token, sessionB1.json.refresh_token);

  // Rotate Session A twice: A1 -> A2 -> A3
  const sessionA2 = await req("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: sessionA1.json.refresh_token },
  });
  assert.equal(sessionA2.status, 200);
  assert.notEqual(sessionA2.json.refresh_token, sessionA1.json.refresh_token);

  const sessionA3 = await req("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: sessionA2.json.refresh_token },
  });
  assert.equal(sessionA3.status, 200);
  assert.notEqual(sessionA3.json.refresh_token, sessionA2.json.refresh_token);

  // Rotated access token works for /users/me and /users/by-username
  const me = await req("GET", "/api/v1/users/me", { token: sessionA3.json.access_token });
  assert.equal(me.status, 200);
  assert.equal(me.json.id, reg.json.id);

  const lookup = await req("GET", `/api/v1/users/by-username/${username.toUpperCase()}`, {
    token: sessionA3.json.access_token,
  });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.json.id, reg.json.id);

  // Reuse old A1 -> 401 and revokes entire Family A (A3 must also fail!)
  const reuse = await req("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: sessionA1.json.refresh_token },
  });
  assert.equal(reuse.status, 401);
  assert.equal(reuse.json?.error?.code, "UNAUTHENTICATED");

  const a3AfterReuse = await req("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: sessionA3.json.refresh_token },
  });
  assert.equal(a3AfterReuse.status, 401);

  // Independent Session B (different family) must STILL be healthy!
  const sessionB2 = await req("POST", "/api/v1/auth/refresh", {
    body: { refresh_token: sessionB1.json.refresh_token },
  });
  assert.equal(sessionB2.status, 200, "Family A revocation must not kill unrelated Family B");
  console.log("[3/5] Multi-session refresh rotation & family reuse detection OK");

  // 4. Logout (idempotent) + Cross-user Revoke Isolation + Revoke All
  const logout1 = await req("POST", "/api/v1/auth/logout", {
    body: { refresh_token: sessionB2.json.refresh_token },
  });
  const logout2 = await req("POST", "/api/v1/auth/logout", {
    body: { refresh_token: sessionB2.json.refresh_token },
  });
  assert.equal(logout1.status, 204);
  assert.equal(logout2.status, 204, "Logout must be idempotent");
  assert.equal(
    (await req("POST", "/api/v1/auth/refresh", { body: { refresh_token: sessionB2.json.refresh_token } })).status,
    401
  );

  // Another user cannot revoke target user's refresh token
  const otherCreds = { username: `other_${tag}`, password: "password123" };
  assert.equal((await req("POST", "/api/v1/auth/register", { body: otherCreds })).status, 201);
  const otherLogin = await req("POST", "/api/v1/auth/login", { body: otherCreds });

  const sessC = await req("POST", "/api/v1/auth/login", {
    body: { username: username.toLowerCase(), password: passwordWithSpaces },
  });
  const sessD = await req("POST", "/api/v1/auth/login", {
    body: { username: username.toLowerCase(), password: passwordWithSpaces },
  });
  assert.equal(sessC.status, 200);
  assert.equal(sessD.status, 200);

  const crossRevoke = await req("POST", "/api/v1/auth/revoke", {
    token: otherLogin.json.access_token,
    body: { refresh_token: sessC.json.refresh_token },
  });
  assert.equal(crossRevoke.status, 200);
  assert.equal(crossRevoke.json.revoked, 0, "Caller must not revoke another user's token");

  // Revoke all active sessions for primary user
  const revokeAll = await req("POST", "/api/v1/auth/revoke", {
    token: sessC.json.access_token,
    body: { revoke_all: true },
  });
  assert.equal(revokeAll.status, 200);
  assert.ok(revokeAll.json.revoked >= 2, `Expected >=2 revoked sessions, got ${revokeAll.json.revoked}`);

  assert.equal(
    (await req("POST", "/api/v1/auth/refresh", { body: { refresh_token: sessC.json.refresh_token } })).status,
    401
  );
  assert.equal(
    (await req("POST", "/api/v1/auth/refresh", { body: { refresh_token: sessD.json.refresh_token } })).status,
    401
  );
  console.log("[4/5] Logout idempotency, cross-user isolation & revoke_all OK");

  // Clean up second user's session as well
  await req("POST", "/api/v1/auth/logout", {
    body: { refresh_token: otherLogin.json.refresh_token },
  });
  console.log("[5/5] Identity + Gateway Full E2E passed!");
}

main().catch((err) => {
  console.error("IDENTITY E2E FAILED:", err);
  process.exit(1);
});
