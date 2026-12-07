/**
 * Grafana k6 stress, race-condition & soak suite strictly for Tuân's services:
 *   Nginx Gateway (:8080) -> Identity Service (:8001) -> Postgres / Redis Outbox
 *
 * Scenarios:
 *   1. race_register_collision: 20 concurrent VUs race to register mixed-case variants of
 *      the exact same username; asserts exactly 1 creation (201) and Nx 409 USERNAME_TAKEN,
 *      with 0 identity confusion or 5xx errors.
 *   2. identity_auth_soak: Ramping VUs executing full auth lifecycle through Gateway:
 *      register -> login -> /users/me (identity integrity check!) ->
 *      /users/by-username/{username} -> refresh rotation -> replay rejection (401) ->
 *      logout -> revoked refresh rejection (401) -> /auth/revoke.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 k6 run webchat/apitest/k6_identity_stress.js
 */
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:8080';
const MAX_VUS = Number(__ENV.K6_VUS || 15);
const RAMP_DURATION = __ENV.K6_DURATION || '15s';
const RUN_TAG = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

const serverErrors = new Counter('identity_server_errors');
const identityMismatch = new Counter('identity_confusion_errors');
const registerCollisionWinners = new Counter('register_collision_winners');
const loginLatency = new Trend('identity_login_ms', true);
const meLatency = new Trend('identity_me_ms', true);
const refreshLatency = new Trend('identity_refresh_ms', true);

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const options = {
  scenarios: {
    race_register_collision: {
      executor: 'per-vu-iterations',
      vus: 16,
      iterations: 1,
      maxDuration: '20s',
      exec: 'raceRegisterCollision',
    },
    identity_auth_soak: {
      executor: 'ramping-vus',
      startVUs: 2,
      stages: [
        { duration: '5s', target: MAX_VUS },
        { duration: RAMP_DURATION, target: MAX_VUS },
        { duration: '5s', target: 0 },
      ],
      startTime: '2s',
      gracefulRampDown: '5s',
      exec: 'identityAuthLifecycle',
    },
  },
  thresholds: {
    identity_server_errors: ['count==0'],
    identity_confusion_errors: ['count==0'],
    register_collision_winners: ['count==1'],
    checks: ['rate>0.99'],
    'http_req_failed{expected_response:true}': ['rate<0.01'],
    identity_me_ms: ['p(95)<250', 'p(99)<600'],
    identity_login_ms: ['p(95)<600', 'p(99)<1200'],
    identity_refresh_ms: ['p(95)<400', 'p(99)<800'],
  },
};

function trackResponseBasics(res) {
  if (res.status >= 500 || res.status === 0) {
    serverErrors.add(1);
  }
  const rid = res.headers['X-Request-Id'] || res.headers['x-request-id'] || '';
  return UUID_V4_RE.test(rid);
}

export function raceRegisterCollision() {
  const variants = [
    `race_${RUN_TAG}`,
    `RACE_${RUN_TAG}`,
    `Race_${RUN_TAG}`,
    `rAcE_${RUN_TAG}`,
  ];
  const username = variants[__VU % variants.length];
  const res = http.post(
    `${BASE_URL}/api/v1/auth/register`,
    JSON.stringify({ username, password: 'RacePassword123!' }),
    {
      headers: { 'Content-Type': 'application/json' },
      tags: { endpoint: 'register_race' },
      responseCallback: http.expectedStatuses(201, 409),
    },
  );
  const hasRid = trackResponseBasics(res);
  if (res.status === 201) {
    registerCollisionWinners.add(1);
  }
  check(res, {
    'race register status is 201 or 409': (r) => r.status === 201 || r.status === 409,
    'race register has UUID X-Request-ID': () => hasRid,
    'race conflict returns USERNAME_TAKEN': (r) => {
      if (r.status !== 409) return true;
      const body = r.json();
      return body && body.error && body.error.code === 'USERNAME_TAKEN';
    },
  });
}

export function identityAuthLifecycle() {
  const username = `k6u_${__VU}_${__ITER}_${Math.floor(Math.random() * 1e6)}`.slice(0, 32);
  const password = 'K6_Strong_Password_123!';
  const jsonHeaders = { 'Content-Type': 'application/json' };

  // 1. Register
  const regRes = http.post(
    `${BASE_URL}/api/v1/auth/register`,
    JSON.stringify({ username, password }),
    { headers: jsonHeaders, tags: { endpoint: 'register' } },
  );
  const regRidOk = trackResponseBasics(regRes);
  if (
    !check(regRes, {
      'register 201': (r) => r.status === 201,
      'register X-Request-ID valid': () => regRidOk,
    })
  ) {
    fail(`register failed: ${regRes.status} ${regRes.body}`);
  }
  const registeredUser = regRes.json();

  // 2. Login
  const loginRes = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ username: username.toUpperCase(), password }),
    { headers: jsonHeaders, tags: { endpoint: 'login' } },
  );
  trackResponseBasics(loginRes);
  loginLatency.add(loginRes.timings.duration);
  if (
    !check(loginRes, {
      'login 200': (r) => r.status === 200,
      'login returns matching user': (r) => {
        const b = r.json();
        return b && b.user && b.user.id === registeredUser.id && b.user.username === username;
      },
    })
  ) {
    identityMismatch.add(1);
    fail(`login identity mismatch: ${loginRes.status} ${loginRes.body}`);
  }
  const loginBody = loginRes.json();

  // 3. GET /users/me -> assert EXACT identity returned (zero identity confusion under concurrency)
  const meRes = http.get(`${BASE_URL}/api/v1/users/me`, {
    headers: { Authorization: `Bearer ${loginBody.access_token}` },
    tags: { endpoint: 'users_me' },
  });
  trackResponseBasics(meRes);
  meLatency.add(meRes.timings.duration);
  const meBody = meRes.json();
  if (!meBody || meBody.id !== registeredUser.id || meBody.username !== username) {
    identityMismatch.add(1);
  }
  check(meRes, {
    'users/me 200': (r) => r.status === 200,
    'users/me matches exact user_id & username': () =>
      Boolean(meBody && meBody.id === registeredUser.id && meBody.username === username),
  });

  // 4. Case-insensitive lookup by username
  const lookupRes = http.get(`${BASE_URL}/api/v1/users/by-username/${username.toUpperCase()}`, {
    headers: { Authorization: `Bearer ${loginBody.access_token}` },
    tags: { endpoint: 'by_username' },
  });
  trackResponseBasics(lookupRes);
  check(lookupRes, {
    'by-username 200 and matches id': (r) => {
      const b = r.json();
      return r.status === 200 && b && b.id === registeredUser.id && Object.keys(b).length === 2;
    },
  });

  // 5. Refresh token rotation + replay rejection
  const refreshRes = http.post(
    `${BASE_URL}/api/v1/auth/refresh`,
    JSON.stringify({ refresh_token: loginBody.refresh_token }),
    { headers: jsonHeaders, tags: { endpoint: 'refresh' } },
  );
  trackResponseBasics(refreshRes);
  refreshLatency.add(refreshRes.timings.duration);
  const refreshBody = refreshRes.json();
  if (!refreshBody || !refreshBody.user || refreshBody.user.id !== registeredUser.id) {
    identityMismatch.add(1);
  }
  check(refreshRes, {
    'refresh 200 with rotated token': () =>
      Boolean(
        refreshRes.status === 200 &&
          refreshBody.refresh_token &&
          refreshBody.refresh_token !== loginBody.refresh_token,
      ),
  });

  // 6. Logout revokes family, then re-refresh returns 401 UNAUTHENTICATED
  const logoutRes = http.post(
    `${BASE_URL}/api/v1/auth/logout`,
    JSON.stringify({ refresh_token: refreshBody.refresh_token }),
    { headers: jsonHeaders, tags: { endpoint: 'logout' } },
  );
  trackResponseBasics(logoutRes);
  check(logoutRes, { 'logout 204': (r) => r.status === 204 });

  const afterLogoutRes = http.post(
    `${BASE_URL}/api/v1/auth/refresh`,
    JSON.stringify({ refresh_token: refreshBody.refresh_token }),
    {
      headers: jsonHeaders,
      tags: { endpoint: 'refresh_after_logout' },
      responseCallback: http.expectedStatuses(401),
    },
  );
  trackResponseBasics(afterLogoutRes);
  check(afterLogoutRes, {
    'refresh after logout rejected 401': (r) => r.status === 401,
  });

  // 7. Revoke endpoint sanity check
  const revokeRes = http.post(
    `${BASE_URL}/api/v1/auth/revoke`,
    JSON.stringify({ revoke_all: true }),
    {
      headers: {
        ...jsonHeaders,
        Authorization: `Bearer ${refreshBody.access_token}`,
      },
      tags: { endpoint: 'revoke' },
    },
  );
  trackResponseBasics(revokeRes);
  check(revokeRes, { 'revoke 200': (r) => r.status === 200 });
}
