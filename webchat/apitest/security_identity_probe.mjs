/**
 * Live OWASP API & Edge Security Probe for Nginx Gateway + Identity Service.
 *
 * Verifies:
 *   1. Gateway blocks /internal/* and path-traversal/URL-encoded bypass attempts (404 JSON).
 *   2. Dirty X-Request-ID headers (CRLF, XSS, SQLi) are replaced with clean UUIDv4.
 *   3. JWT tampering (alg=none, wrong secret, expired, audience confusion) is rejected (401).
 *   4. Account enumeration parity on /api/v1/auth/login (nonexistent vs bad password).
 *   5. Strict schema & non-UTF-8 body rejection (422 VALIDATION_ERROR).
 *   6. Cross-user /auth/revoke isolation (User B cannot revoke User A's refresh token).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertErrorEnvelope(status, body, expectedCodes, context) {
  assert.ok(body && typeof body === 'object', `${context}: expected JSON object`);
  assert.match(String(body.request_id || ''), UUID_V4_RE, `${context}: invalid request_id`);
  assert.ok(body.error && typeof body.error === 'object', `${context}: missing error object`);
  assert.ok(
    expectedCodes.includes(body.error.code),
    `${context}: status=${status} unexpected code=${body.error.code}`,
  );
}

function forgeJwt({ header, payload, secret = '' }) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const head = b64(header);
  const body = b64(payload);
  if (!secret) {
    return `${head}.${body}.`;
  }
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

async function main() {
  const suffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const victimUser = `secv_${suffix}`.slice(0, 30);
  const attackerUser = `seca_${suffix}`.slice(0, 30);
  const password = 'SecProbePassword123!';

  // Register Victim & Attacker through Gateway
  const rV = await fetch(`${BASE_URL}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: victimUser, password }),
  });
  assert.equal(rV.status, 201, `register victim failed: ${rV.status}`);
  const victim = await rV.json();

  const rA = await fetch(`${BASE_URL}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: attackerUser, password }),
  });
  assert.equal(rA.status, 201, `register attacker failed: ${rA.status}`);

  const lV = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: victimUser, password }),
  });
  assert.equal(lV.status, 200);
  const victimTokens = await lV.json();

  const lA = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: attackerUser, password }),
  });
  assert.equal(lA.status, 200);
  const attackerTokens = await lA.json();

  // 1. Gateway /internal/* and traversal bypass attempts MUST be blocked (404 at Gateway, 401 if direct service)
  const isDirectService = process.env.GATEWAY_MODE === '0';
  const internalProbes = isDirectService
    ? [`/internal/v1/users/${victim.id}`]
    : [
        `/internal/v1/users/${victim.id}`,
        `/internal/`,
        `/api/v1/auth/../../internal/v1/users/${victim.id}`,
        `/%69nternal/v1/users/${victim.id}`,
        `//internal/v1/users/${victim.id}`,
      ];
  for (const path of internalProbes) {
    const res = await fetch(`${BASE_URL}${path}`, {
      headers: { Authorization: `Bearer ${victimTokens.access_token}` },
    });
    const expectedStatus = isDirectService ? 401 : 404;
    const expectedCodes = isDirectService ? ['UNAUTHENTICATED'] : ['NOT_FOUND'];
    assert.equal(res.status, expectedStatus, `internal bypass leaked status=${res.status} on ${path}`);
    const body = await res.json().catch(() => null);
    if (body) {
      assertErrorEnvelope(res.status, body, expectedCodes, `internal probe ${path}`);
    }
  }

  // 2. Dirty X-Request-ID (XSS / SQLi / oversized) normalized to UUIDv4
  for (const dirtyRid of [
    '<script>alert(1)</script>',
    "' OR 1=1 --",
    'not-a-uuid-at-all',
  ]) {
    const res = await fetch(`${BASE_URL}/api/v1/users/me`, {
      headers: { 'X-Request-ID': dirtyRid },
    });
    assert.equal(res.status, 401);
    const echoRid = res.headers.get('x-request-id') || '';
    assert.match(echoRid, UUID_V4_RE, `dirty request_id leaked: ${echoRid}`);
    const body = await res.json();
    assertErrorEnvelope(res.status, body, ['UNAUTHENTICATED'], 'dirty request_id');
    assert.equal(body.request_id, echoRid);
  }

  // 3. JWT tampering: alg=none, wrong secret, expired, tampered signature, audience confusion
  const [h, p, s] = victimTokens.access_token.split('.');
  const tamperedSig = `${h}.${p}.${s.slice(0, -4)}AAAA`;
  const algNone = forgeJwt({
    header: { alg: 'none', typ: 'JWT' },
    payload: { sub: victim.id, username: victimUser, aud: 'webchat', exp: 9999999999 },
  });
  const wrongSecret = forgeJwt({
    header: { alg: 'HS256', typ: 'JWT' },
    payload: { sub: victim.id, username: victimUser, aud: 'webchat', exp: 9999999999 },
    secret: 'wrong-attacker-secret-32-bytes-long!',
  });
  const badAud = forgeJwt({
    header: { alg: 'HS256', typ: 'JWT' },
    payload: { sub: 'social', aud: 'identity-internal', exp: 9999999999 },
    secret: 'dev-webchat-jwt-secret-change-me-32chars',
  });

  for (const tok of [tamperedSig, algNone, wrongSecret, badAud, 'invalid.token']) {
    const res = await fetch(`${BASE_URL}/api/v1/users/me`, {
      headers: { Authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 401, `accepted forged JWT`);
    assertErrorEnvelope(res.status, await res.json(), ['UNAUTHENTICATED'], 'forged JWT');
  }

  // 4. Account enumeration parity
  const eNoUser = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `missing_${suffix}`, password }),
  });
  const eBadPw = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: victimUser, password: 'WrongPassword123!' }),
  });
  assert.equal(eNoUser.status, 401);
  assert.equal(eBadPw.status, 401);
  assert.deepEqual((await eNoUser.json()).error, (await eBadPw.json()).error);

  // 5. Mass assignment, strict boolean, explicit null, and non-UTF-8 raw body -> 422
  const strictProbes = [
    ['/api/v1/auth/register', JSON.stringify({ username: `m_${suffix}`, password, is_admin: true })],
    ['/api/v1/auth/revoke', JSON.stringify({ revoke_all: 0 })],
    ['/api/v1/auth/revoke', JSON.stringify({ refresh_token: null })],
  ];
  for (const [path, bodyStr] of strictProbes) {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${victimTokens.access_token}`,
      },
      body: bodyStr,
    });
    assert.equal(res.status, 422, `${path} should reject strict violation (${bodyStr})`);
    assertErrorEnvelope(res.status, await res.json(), ['VALIDATION_ERROR'], `strict ${path}`);
  }

  const rawBadUtf8 = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: new Uint8Array([0xff, 0xfe, 0x25, 0x43]),
  });
  assert.equal(rawBadUtf8.status, 422, 'non-UTF-8 body must map to 422 VALIDATION_ERROR');
  assertErrorEnvelope(rawBadUtf8.status, await rawBadUtf8.json(), ['VALIDATION_ERROR'], 'raw UTF-8');

  // 6. Cross-user refresh token revoke isolation
  const crossRevoke = await fetch(`${BASE_URL}/api/v1/auth/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${attackerTokens.access_token}`,
    },
    body: JSON.stringify({ refresh_token: victimTokens.refresh_token }),
  });
  assert.equal(crossRevoke.status, 200);
  assert.deepEqual(await crossRevoke.json(), { revoked: 0 });

  const victimStillWorks = await fetch(`${BASE_URL}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: victimTokens.refresh_token }),
  });
  assert.equal(victimStillWorks.status, 200, 'attacker must NOT be able to revoke victim session');

  // 7. Security headers on auth routes & Gateway
  assert.equal(lV.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(lV.headers.get('cache-control'), 'no-store');
  if (!isDirectService) {
    assert.equal(lV.headers.get('x-frame-options'), 'DENY');
  }

  // 8. Immediate JWT access token invalidation on revoke_all
  const freshVictimLogin = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: victimUser, password }),
  });
  assert.equal(freshVictimLogin.status, 200);
  const freshVictimTokens = await freshVictimLogin.json();
  const revAll = await fetch(`${BASE_URL}/api/v1/auth/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${freshVictimTokens.access_token}`,
    },
    body: JSON.stringify({ revoke_all: true }),
  });
  assert.equal(revAll.status, 200);
  const afterRevokeMe = await fetch(`${BASE_URL}/api/v1/users/me`, {
    headers: { Authorization: `Bearer ${freshVictimTokens.access_token}` },
  });
  assert.equal(afterRevokeMe.status, 401, 'access token must die immediately after revoke_all');

  // 9. Failed-login brute-force lockout (429 RATE_LIMITED + Retry-After)
  const bfUser = `bf_${suffix}`.slice(0, 30);
  await fetch(`${BASE_URL}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: bfUser, password }),
  });
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    const attempt = await fetch(`${BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: bfUser, password: `Wrong_${i}` }),
    });
    if (attempt.status === 429) {
      assertErrorEnvelope(429, await attempt.json(), ['RATE_LIMITED'], 'brute-force 429');
      assert.ok(Number(attempt.headers.get('retry-after')) >= 1, '429 must include Retry-After');
      hit429 = true;
      break;
    }
    assert.equal(attempt.status, 401);
  }
  assert.ok(hit429, 'repeated failed logins must trigger 429 RATE_LIMITED');

  console.log('SECURITY_IDENTITY_PROBE_OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
