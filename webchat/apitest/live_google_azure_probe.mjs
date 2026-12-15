#!/usr/bin/env node
/**
 * Live Integration & Boundary Probe for Google OAuth (PKCE + Cookie + Exchange)
 * and Azure Speech TTS (/api/v1/tts).
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 WEB_URL=http://127.0.0.1:5173 node webchat/apitest/live_google_azure_probe.mjs
 */
import assert from 'node:assert/strict';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const WEB_URL = (process.env.WEB_URL || 'http://127.0.0.1:5173').replace(/\/+$/, '');
const ALLOW_GOOGLE_DISABLED = process.env.ALLOW_GOOGLE_DISABLED === '1';
const ALLOW_AZURE_UNAVAILABLE = process.env.ALLOW_AZURE_UNAVAILABLE === '1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function req(baseUrl, method, path, { token, body, headers = {}, redirect = 'follow' } = {}) {
  const h = { ...headers };
  if (token) h['Authorization'] = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers: h, body: payload, redirect });
  const ct = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  if (ct.includes('application/json') && buf.length > 0) {
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {
      json = { _raw: buf.toString('utf8') };
    }
  }
  return { status: res.status, headers: res.headers, json, buf, contentType: ct };
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function isMp3Buffer(buf) {
  if (buf.length < 1000) return false;
  const isId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
  const isFrameSync = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  return isId3 || isFrameSync;
}

async function testAzureTts(token) {
  console.log('[1/2] Testing Azure Speech TTS (/api/v1/tts)...');

  const unauth = await req(BASE_URL, 'POST', '/api/v1/tts', { body: { text: 'Xin chào' } });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.json?.error?.code, 'UNAUTHENTICATED');

  const blank = await req(BASE_URL, 'POST', '/api/v1/tts', { token, body: { text: '   ' } });
  assert.equal(blank.status, 422);

  const badVoice = await req(BASE_URL, 'POST', '/api/v1/tts', {
    token,
    body: { text: 'Xin chào', voice: "vi-VN-HoaiMyNeural' /><bad" },
  });
  assert.equal(badVoice.status, 422);

  const liveDefault = await req(BASE_URL, 'POST', '/api/v1/tts', {
    token,
    body: { text: 'Xin chào WebChat kiểm thử Azure Speech' },
  });
  if (ALLOW_AZURE_UNAVAILABLE && liveDefault.status === 503) {
    assert.equal(liveDefault.json?.error?.code, 'TTS_UNAVAILABLE');
    console.log('  - Azure TTS returned 503 TTS_UNAVAILABLE (allowed by ALLOW_AZURE_UNAVAILABLE=1)');
    return;
  }
  assert.equal(liveDefault.status, 200, `Expected 200 from live Azure TTS, got ${liveDefault.status}: ${liveDefault.buf.toString('utf8')}`);
  assert.ok(liveDefault.contentType.includes('audio/mpeg'), `Unexpected content-type: ${liveDefault.contentType}`);
  assert.equal(liveDefault.headers.get('cache-control'), 'no-store');
  assert.ok(isMp3Buffer(liveDefault.buf), `Expected valid MP3 >= 1000 bytes, got len=${liveDefault.buf.length}`);

  const liveMale = await req(BASE_URL, 'POST', '/api/v1/tts', {
    token,
    body: { text: 'Chào buổi tối', voice: 'vi-VN-NamMinhNeural' },
  });
  assert.equal(liveMale.status, 200, `Second voice failed: ${liveMale.status}`);
  assert.ok(liveMale.contentType.includes('audio/mpeg'));
  assert.ok(isMp3Buffer(liveMale.buf), `Second voice invalid MP3 len=${liveMale.buf.length}`);
  console.log(`  - Azure TTS live OK (default=${liveDefault.buf.length}B, NamMinh=${liveMale.buf.length}B MP3)`);
}

async function testGoogleOAuth() {
  console.log('[2/2] Testing Google OAuth 2.0 + PKCE live boundary...');

  const start = await req(WEB_URL, 'GET', '/api/v1/auth/google/start', { redirect: 'manual' });
  if (ALLOW_GOOGLE_DISABLED && start.status === 501) {
    assert.equal(start.json?.error?.code, 'GOOGLE_DISABLED');
    const exDis = await req(WEB_URL, 'POST', '/api/v1/auth/google/exchange', { body: { code: 'x', state: 'y' } });
    assert.equal(exDis.status, 501);
    assert.equal(exDis.json?.error?.code, 'GOOGLE_DISABLED');
    console.log('  - Google OAuth disabled (501 GOOGLE_DISABLED) OK');
    return;
  }

  assert.equal(start.status, 302, `Expected 302 from /google/start, got ${start.status}`);
  const location = start.headers.get('location') || '';
  const authUrl = new URL(location);
  assert.equal(`${authUrl.origin}${authUrl.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.match(authUrl.searchParams.get('client_id') || '', /\.apps\.googleusercontent\.com$/);
  assert.equal(authUrl.searchParams.get('redirect_uri'), `${WEB_URL}/auth/google/callback`);
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  const scope = (authUrl.searchParams.get('scope') || '').split(/\s+/);
  for (const s of ['openid', 'email', 'profile']) {
    assert.ok(scope.includes(s), `Missing OIDC scope ${s}`);
  }
  const state = authUrl.searchParams.get('state') || '';
  const nonce = authUrl.searchParams.get('nonce') || '';
  const challenge = authUrl.searchParams.get('code_challenge') || '';
  assert.ok(state.length >= 16 && nonce.length >= 16 && challenge.length >= 20);

  const setCookies = getSetCookies(start.headers);
  const flowCookieHeader = setCookies.find((c) => c.startsWith('wc_google_flow='));
  assert.ok(flowCookieHeader, `Missing wc_google_flow cookie: ${JSON.stringify(setCookies)}`);
  assert.match(flowCookieHeader, /httponly/i);
  assert.match(flowCookieHeader, /path=\/api\/v1\/auth\/google/i);
  assert.match(flowCookieHeader, /samesite=lax/i);
  if (WEB_URL.startsWith('http://')) {
    assert.doesNotMatch(flowCookieHeader, /;\s*secure\b/i, 'HTTP dev origin must not set Secure flag on wc_google_flow');
  }
  const cookiePair = flowCookieHeader.split(';', 1)[0];

  const callbackPage = await req(WEB_URL, 'GET', '/auth/google/callback?code=probe-code&state=probe-state');
  assert.equal(callbackPage.status, 200);
  assert.ok(callbackPage.contentType.includes('text/html'), `Callback route did not serve SPA HTML: ${callbackPage.contentType}`);

  const noCookieEx = await req(WEB_URL, 'POST', '/api/v1/auth/google/exchange', {
    body: { code: 'probe-code', state },
  });
  assert.equal(noCookieEx.status, 400);
  assert.equal(noCookieEx.json?.error?.code, 'OAUTH_STATE_INVALID');

  const wrongStateEx = await req(WEB_URL, 'POST', '/api/v1/auth/google/exchange', {
    headers: { Cookie: cookiePair },
    body: { code: 'probe-code', state: 'mismatched-state-value' },
  });
  assert.equal(wrongStateEx.status, 400);
  assert.equal(wrongStateEx.json?.error?.code, 'OAUTH_STATE_INVALID');
  const clearedOnWrongState = getSetCookies(wrongStateEx.headers).find((c) => c.startsWith('wc_google_flow='));
  assert.ok(
    clearedOnWrongState && (/max-age=0/i.test(clearedOnWrongState) || clearedOnWrongState.startsWith('wc_google_flow=""') || clearedOnWrongState.startsWith('wc_google_flow=;')),
    'Expected wc_google_flow cookie to be cleared on OAUTH_STATE_INVALID',
  );

  // Matching state + valid cookie reaches Google's live /token endpoint and rejects bogus code with 401
  const bogusCodeEx = await req(WEB_URL, 'POST', '/api/v1/auth/google/exchange', {
    headers: { Cookie: cookiePair },
    body: { code: '4/0AcvDMrInvalidProbeCodeForTesting', state },
  });
  assert.equal(bogusCodeEx.status, 401, `Expected 401 GOOGLE_CODE_INVALID, got ${bogusCodeEx.status}: ${bogusCodeEx.buf.toString('utf8')}`);
  assert.equal(bogusCodeEx.json?.error?.code, 'GOOGLE_CODE_INVALID');

  // Single-use state: replaying same state + cookie must fail with 400 OAUTH_STATE_INVALID and clear cookie
  const replayEx = await req(WEB_URL, 'POST', '/api/v1/auth/google/exchange', {
    headers: { Cookie: cookiePair },
    body: { code: '4/0AcvDMrInvalidProbeCodeForTesting', state },
  });
  assert.equal(replayEx.status, 400);
  assert.equal(replayEx.json?.error?.code, 'OAUTH_STATE_INVALID');
  const clearedOnReplay = getSetCookies(replayEx.headers).find((c) => c.startsWith('wc_google_flow='));
  assert.ok(
    clearedOnReplay && (/max-age=0/i.test(clearedOnReplay) || clearedOnReplay.startsWith('wc_google_flow=""') || clearedOnReplay.startsWith('wc_google_flow=;')),
    'Expected wc_google_flow cookie to be cleared on replay OAUTH_STATE_INVALID',
  );

  console.log('  - Google OAuth live PKCE/cookie/callback/single-use exchange OK');
}

async function main() {
  console.log(`=== Live Google OAuth + Azure TTS Probe (${BASE_URL} | ${WEB_URL}) ===`);
  const tag = Date.now().toString(36).slice(-6);
  const username = `ga_probe_${tag}`;
  const password = 'ProbePassword123!';

  const reg = await req(BASE_URL, 'POST', '/api/v1/auth/register', { body: { username, password } });
  assert.equal(reg.status, 201, `Register failed: ${reg.status}`);
  const login = await req(BASE_URL, 'POST', '/api/v1/auth/login', { body: { username, password } });
  assert.equal(login.status, 200, `Login failed: ${login.status}`);

  await testAzureTts(login.json.access_token);
  await testGoogleOAuth();
  console.log('LIVE_GOOGLE_AZURE_PROBE_OK');
}

main().catch((err) => {
  console.error('LIVE_GOOGLE_AZURE_PROBE_FAILED:', err);
  process.exit(1);
});
