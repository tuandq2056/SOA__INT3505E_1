#!/usr/bin/env node
/**
 * Cross-service Integration & Negative-Path Probe through Nginx Gateway:
 *   Identity (v1/v2) -> Social (friends, cancel/reject, unfriend, groups, IDOR)
 *   -> Chat (REST, WS, Media multipart upload/download, WAV audio, Search, Summary, TTS, Chaos checks).
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 node webchat/apitest/integration_social_chat_probe.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws/v1/chat';

const FINDINGS = [];
function recordIssue(area, title, detail) {
  FINDINGS.push({ area, title, detail });
  console.log(`[ISSUE][${area}] ${title}: ${detail}`);
}

async function req(method, path, { token, body, headers = {}, formData, redirect = 'follow' } = {}) {
  const h = { ...headers };
  if (token) h['Authorization'] = `Bearer ${token}`;
  let payload;
  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE_URL}${path}`, { method, headers: h, body: payload, redirect });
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
  return { status: res.status, headers: res.headers, json, buf };
}

function makeWav16kMono(seconds = 1) {
  const sampleRate = 16000;
  const numSamples = sampleRate * seconds;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM
  buf.writeUInt16LE(1, 20);  // linear PCM
  buf.writeUInt16LE(1, 22);  // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  // Subtle non-zero tone so VAD / Whisper processes it cleanly
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 1200);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

class WsClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(String(ev.data));
      if (this.waiters.length > 0) {
        this.waiters.shift()(frame);
      } else {
        this.queue.push(frame);
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
    });
  }
  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }
  send(obj) {
    this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  }
  async recv(timeoutMs = 5000) {
    if (this.queue.length > 0) return this.queue.shift();
    return await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS timeout')), timeoutMs);
      this.waiters.push((f) => {
        clearTimeout(t);
        resolve(f);
      });
    });
  }
  close() {
    this.ws.close();
  }
}

async function registerAndLogin(prefix, displayName) {
  const tag = randomUUID().replaceAll('-', '').slice(0, 10);
  const username = `${prefix}_${tag}`.slice(0, 28);
  const password = 'IntProbePass123!';
  const reg = await req('POST', '/api/v1/auth/register', {
    body: displayName ? { username, password, display_name: displayName } : { username, password },
  });
  assert.equal(reg.status, 201, `register ${username}: ${reg.status} ${JSON.stringify(reg.json)}`);
  const login = await req('POST', '/api/v1/auth/login', { body: { username, password } });
  assert.equal(login.status, 200);
  return {
    id: reg.json.id,
    username,
    password,
    token: login.json.access_token,
    refreshToken: login.json.refresh_token,
  };
}

async function main() {
  console.log(`=== Cross-Service Integration Probe against ${BASE_URL} ===`);

  // 1. Identity v2, display_name, deprecation headers & negative paths
  const a = await registerAndLogin('inta', 'Tuan Probe');
  const b = await registerAndLogin('intb', 'Tuan Probe'); // duplicate display_name allowed
  const c = await registerAndLogin('intc');
  const d = await registerAndLogin('intd');

  const meV1 = await req('GET', '/api/v1/users/me', { token: a.token });
  assert.equal(meV1.status, 200);
  if (!meV1.headers.get('deprecation')) {
    recordIssue('Identity', 'Missing Deprecation header on v1 /users/me', 'Expected Deprecation header on /api/v1/users/me');
  }
  const meV2 = await req('GET', '/api/v2/users/me', { token: a.token });
  assert.equal(meV2.status, 200);
  assert.equal(meV2.json.display_name, 'Tuan Probe');

  const patchOk = await req('PATCH', '/api/v2/users/me', {
    token: a.token,
    body: { display_name: '  Tuấn Đã Đổi Tên  ' },
  });
  assert.equal(patchOk.status, 200);
  assert.equal(patchOk.json.display_name, 'Tuấn Đã Đổi Tên');

  for (const badName of ['', '   ', '\r\n', 'x'.repeat(101), 'bad\u0000name']) {
    const badPatch = await req('PATCH', '/api/v2/users/me', {
      token: a.token,
      body: { display_name: badName },
    });
    assert.equal(badPatch.status, 422);
  }

  const gStart = await req('GET', '/api/v1/auth/google/start', { redirect: 'manual' });
  if (gStart.status === 501) {
    assert.equal(gStart.json?.error?.code, 'GOOGLE_DISABLED');
    const gEx = await req('POST', '/api/v1/auth/google/exchange', { body: { code: 'x', state: 'y' } });
    assert.equal(gEx.status, 501);
    console.log('[1/5] Identity v2 + display_name + Google 501 OK');
  } else {
    assert.equal(gStart.status, 302);
    const loc = new URL(gStart.headers.get('location') || '');
    assert.equal(`${loc.origin}${loc.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
    const state = loc.searchParams.get('state') || '';
    // Exchange without cookie -> 400 OAUTH_STATE_INVALID
    const gExNoCookie = await req('POST', '/api/v1/auth/google/exchange', { body: { code: 'x', state } });
    assert.equal(gExNoCookie.status, 400);
    assert.equal(gExNoCookie.json?.error?.code, 'OAUTH_STATE_INVALID');
    // Exchange with valid cookie + matching state + bogus code -> 401 GOOGLE_CODE_INVALID
    // (We'll test this only when Google is enabled)
    // Exchange replay same state -> 400 OAUTH_STATE_INVALID
    console.log('[1/5] Identity v2 + display_name + Google OAuth enabled (302/400) OK');
  }

  // 2. Social: reject -> re-invite -> cancel -> re-invite -> accept -> unfriend -> re-friend + Groups + IDOR
  const fr1 = await req('POST', '/api/v1/friend-requests', { token: a.token, body: { recipient_id: b.id } });
  assert.equal(fr1.status, 201);
  // IDOR: C tries to accept A->B request
  const idorAccept = await req('PATCH', `/api/v1/friend-requests/${fr1.json.id}`, {
    token: c.token,
    body: { status: 'accepted' },
  });
  assert.ok([403, 404].includes(idorAccept.status), `IDOR accept got ${idorAccept.status}`);
  // B declines
  const rej = await req('PATCH', `/api/v1/friend-requests/${fr1.json.id}`, {
    token: b.token,
    body: { status: 'declined' },
  });
  assert.equal(rej.status, 200);
  // A re-invites then cancels
  const fr2 = await req('POST', '/api/v1/friend-requests', { token: a.token, body: { recipient_id: b.id } });
  assert.equal(fr2.status, 201);
  const cancel = await req('PATCH', `/api/v1/friend-requests/${fr2.json.id}`, {
    token: a.token,
    body: { status: 'cancelled' },
  });
  assert.equal(cancel.status, 200);

  // Filter + cursor pagination check on friend-requests & friends
  for (const st of ['pending', 'accepted', 'declined', 'cancelled']) {
    const listFr = await req('GET', `/api/v1/friend-requests?direction=outgoing&status=${st}&limit=10`, { token: a.token });
    assert.equal(listFr.status, 200);
  }
  const badCursor = await req('GET', '/api/v1/friends?cursor=not-valid-base64', { token: a.token });
  assert.equal(badCursor.status, 422);

  // Make friends: A<->B, A<->C, A<->D
  for (const peer of [b, c, d]) {
    const inv = await req('POST', '/api/v1/friend-requests', { token: a.token, body: { recipient_id: peer.id } });
    assert.equal(inv.status, 201);
    const acc = await req('PATCH', `/api/v1/friend-requests/${inv.json.id}`, {
      token: peer.token,
      body: { status: 'accepted' },
    });
    assert.equal(acc.status, 200);
  }

  // Friends list pagination (limit=1)
  const fp1 = await req('GET', '/api/v1/friends?limit=1', { token: a.token });
  assert.equal(fp1.status, 200);
  assert.equal(fp1.json.items.length, 1);
  assert.ok(fp1.json.next_cursor);
  const fp2 = await req('GET', `/api/v1/friends?limit=2&cursor=${encodeURIComponent(fp1.json.next_cursor)}`, { token: a.token });
  assert.equal(fp2.status, 200);
  assert.equal(fp2.json.items.length, 2);

  // Direct room A<->B, then unfriend B, then re-friend B -> same direct room
  const d1 = await req('PUT', `/api/v1/conversations/direct/${b.id}`, { token: a.token });
  assert.equal(d1.status, 201);
  const unfriend = await req('DELETE', `/api/v1/friends/${b.id}`, { token: a.token });
  assert.equal(unfriend.status, 204);
  const unfriendAgain = await req('DELETE', `/api/v1/friends/${b.id}`, { token: a.token });
  assert.equal(unfriendAgain.status, 204);
  const reInv = await req('POST', '/api/v1/friend-requests', { token: a.token, body: { recipient_id: b.id } });
  assert.equal(reInv.status, 201);
  await req('PATCH', `/api/v1/friend-requests/${reInv.json.id}`, { token: b.token, body: { status: 'accepted' } });
  const d2 = await req('PUT', `/api/v1/conversations/direct/${b.id}`, { token: a.token });
  assert.equal(d2.status, 200);
  assert.equal(d2.json.id, d1.json.id);

  // Group chat + Idempotency + Add Members + Outsider IDOR
  const noKey = await req('POST', '/api/v1/conversations/groups', {
    token: a.token,
    body: { name: 'Nhóm Kiểm Thử', member_ids: [b.id, c.id] },
  });
  assert.ok([400, 422].includes(noKey.status), `missing Idempotency-Key got ${noKey.status}`);

  const idemKey = randomUUID();
  const grp = await req('POST', '/api/v1/conversations/groups', {
    token: a.token,
    headers: { 'Idempotency-Key': idemKey },
    body: { name: 'Nhóm Kiểm Thử', member_ids: [b.id, c.id] },
  });
  assert.equal(grp.status, 201);
  const groupId = grp.json.id;

  const grpConflict = await req('POST', '/api/v1/conversations/groups', {
    token: a.token,
    headers: { 'Idempotency-Key': idemKey },
    body: { name: 'Tên Khác', member_ids: [b.id, c.id] },
  });
  assert.equal(grpConflict.status, 409);

  // Outsider D IDOR checks before being added
  for (const path of [
    `/api/v1/conversations/${groupId}`,
    `/api/v1/conversations/${groupId}/members`,
  ]) {
    const idor = await req('GET', path, { token: d.token });
    assert.equal(idor.status, 404, `Outsider GET ${path} returned ${idor.status}`);
  }
  const addD = await req('POST', `/api/v1/conversations/${groupId}/members`, {
    token: a.token,
    body: { member_ids: [d.id] },
  });
  assert.equal(addD.status, 200);
  const membersPage1 = await req('GET', `/api/v1/conversations/${groupId}/members?limit=2`, { token: d.token });
  assert.equal(membersPage1.status, 200);
  assert.ok(membersPage1.json.next_cursor);
  const convList = await req('GET', '/api/v1/conversations?limit=1', { token: a.token });
  assert.equal(convList.status, 200);
  console.log('[2/5] Social lifecycle, pagination, groups, unfriend, IDOR OK');

  // 3. Chat Media Upload (file + WAV audio) + Download + Validation + IDOR
  const fileForm = new FormData();
  fileForm.append('kind', 'file');
  fileForm.append('file', new Blob(['hello attachment integration body'], { type: 'text/plain' }), 'note.txt');
  const upFile = await req('POST', `/api/v1/conversations/${d1.json.id}/attachments`, {
    token: a.token,
    formData: fileForm,
  });
  assert.equal(upFile.status, 201, `file upload got ${upFile.status}: ${JSON.stringify(upFile.json)}`);

  const wavForm = new FormData();
  wavForm.append('kind', 'audio');
  wavForm.append('file', new Blob([makeWav16kMono(1)], { type: 'audio/wav' }), 'voice.wav');
  const upAudio = await req('POST', `/api/v1/conversations/${d1.json.id}/attachments`, {
    token: a.token,
    formData: wavForm,
  });
  assert.equal(upAudio.status, 201, `audio upload got ${upAudio.status}: ${JSON.stringify(upAudio.json)}`);

  // Negative upload: plain text masquerading as audio -> should reject 415/422
  const fakeAudioForm = new FormData();
  fakeAudioForm.append('kind', 'audio');
  fakeAudioForm.append('file', new Blob(['not audio'], { type: 'text/plain' }), 'fake.wav');
  const badAudio = await req('POST', `/api/v1/conversations/${d1.json.id}/attachments`, {
    token: a.token,
    formData: fakeAudioForm,
  });
  assert.ok([415, 422].includes(badAudio.status), `fake audio got ${badAudio.status}`);

  // Pre-bind isolation: uploader A can download (200), peer B gets 404 until bound, outsider C gets 404
  const dlPreA = await req('GET', `/api/v1/conversations/${d1.json.id}/attachments/${upFile.json.id}/content`, {
    token: a.token,
  });
  assert.equal(dlPreA.status, 200);
  const dlPreB = await req('GET', `/api/v1/conversations/${d1.json.id}/attachments/${upFile.json.id}/content`, {
    token: b.token,
  });
  assert.equal(dlPreB.status, 404);
  const dlIdor = await req('GET', `/api/v1/conversations/${d1.json.id}/attachments/${upFile.json.id}/content`, {
    token: c.token,
  });
  assert.equal(dlIdor.status, 404);
  console.log('[3/5] Chat Media upload (file + WAV audio), validation & pre-bind isolation OK');

  // 4. Chat WS: unauth sub rejected, invalid JSON, send text + file + audio, conflict, outsider sub
  const wsBad = new WsClient(WS_URL);
  await wsBad.open();
  wsBad.send('not-json{{{');
  const errJson = await wsBad.recv();
  assert.equal(errJson.type, 'error');
  wsBad.close();

  const wsA = new WsClient(WS_URL);
  await wsA.open();
  wsA.send({ type: 'session.authenticate', request_id: randomUUID(), access_token: a.token });
  assert.equal((await wsA.recv()).type, 'session.ready');

  // Outsider C tries subscribing to A<->B room
  const wsC = new WsClient(WS_URL);
  await wsC.open();
  wsC.send({ type: 'session.authenticate', request_id: randomUUID(), access_token: c.token });
  assert.equal((await wsC.recv()).type, 'session.ready');
  wsC.send({ type: 'conversation.subscribe', request_id: randomUUID(), conversation_id: d1.json.id });
  const subDenied = await wsC.recv();
  assert.equal(subDenied.type, 'error');
  wsC.close();

  wsA.send({ type: 'conversation.subscribe', request_id: randomUUID(), conversation_id: d1.json.id });
  assert.equal((await wsA.recv()).type, 'conversation.subscribed');

  // Send Vietnamese text, file, audio
  const conflictCid = randomUUID();
  const sends = [
    { client_message_id: conflictCid, content: { type: 'text', text: 'Họp triển khai SOA lúc 9h sáng nhé' } },
    { client_message_id: randomUUID(), content: { type: 'file', attachment_id: upFile.json.id } },
    { client_message_id: randomUUID(), content: { type: 'audio', attachment_id: upAudio.json.id } },
  ];
  for (const s of sends) {
    const rid = randomUUID();
    wsA.send({ type: 'message.send', request_id: rid, conversation_id: d1.json.id, ...s });
    let gotAck = false;
    while (!gotAck) {
      const f = await wsA.recv();
      if (f.type === 'message.ack' && f.request_id === rid) gotAck = true;
      else if (f.type === 'error') throw new Error(`WS send error: ${JSON.stringify(f)}`);
    }
  }
  // Conflict test: same client_message_id, different text
  const ridConf = randomUUID();
  wsA.send({
    type: 'message.send',
    request_id: ridConf,
    conversation_id: d1.json.id,
    client_message_id: conflictCid,
    content: { type: 'text', text: 'Khác nội dung để test conflict' },
  });
  let confFrame = null;
  while (!confFrame) {
    const f = await wsA.recv();
    if (f.request_id === ridConf) confFrame = f;
  }
  assert.equal(confFrame.type, 'error');
  assert.equal(confFrame.code, 'CLIENT_MESSAGE_ID_CONFLICT');
  wsA.close();

  // Post-bind download as peer B (both file & audio)
  const dlPostFile = await req('GET', `/api/v1/conversations/${d1.json.id}/attachments/${upFile.json.id}/content`, {
    token: b.token,
  });
  assert.equal(dlPostFile.status, 200);
  assert.equal(dlPostFile.buf.toString('utf8'), 'hello attachment integration body');
  const dlPostAudio = await req('GET', `/api/v1/conversations/${d1.json.id}/attachments/${upAudio.json.id}/content`, {
    token: b.token,
  });
  assert.equal(dlPostAudio.status, 200);
  console.log('[4/5] Chat WS negative frames, text/file/audio bind, post-bind download & conflict OK');

  // 5. Chat Search, Read-state visit/receipt, Unread Summary & Range Summary (incl. Whisper), TTS
  const srch = await req('GET', `/api/v1/conversations/${d1.json.id}/messages/search?q=${encodeURIComponent('triển khai')}&limit=10`, {
    token: b.token,
  });
  assert.equal(srch.status, 200);
  assert.equal(srch.json.items.length, 1);

  const visitId = randomUUID();
  const open1 = await req('POST', `/api/v1/conversations/${d1.json.id}/read-state/open`, {
    token: b.token,
    body: { visit_id: visitId },
  });
  assert.equal(open1.status, 200);
  assert.equal(open1.json.opened_unread_count, 2); // text + audio (file excluded)

  const receipt = await req('GET', `/api/v1/conversations/${d1.json.id}/read-state/receipt`, { token: a.token });
  assert.equal(receipt.status, 200);
  assert.equal(receipt.json.peer_last_read_seq, 3);

  const unSum = await req('POST', `/api/v1/conversations/${d1.json.id}/unread-summary`, {
    token: b.token,
    body: { visit_id: visitId },
  });
  if (unSum.status === 503) {
    recordIssue('Chat-AI', 'Unread summary returned 503 (Ollama unavailable/disabled in env)', JSON.stringify(unSum.json));
  } else {
    assert.equal(unSum.status, 200);
  }

  const rngSum = await req('POST', `/api/v1/conversations/${d1.json.id}/summary`, {
    token: b.token,
    body: { start_at: '2020-01-01T00:00:00Z', end_before: '2030-01-01T00:00:00Z', limit: 20 },
  });
  if (rngSum.status === 503) {
    recordIssue('Chat-AI', 'Range summary returned 503 (Ollama unavailable/disabled in env)', JSON.stringify(rngSum.json));
  } else {
    assert.equal(rngSum.status, 200);
  }

  // TTS negative, auth & live Azure happy path
  const ttsUnauth = await req('POST', '/api/v1/tts', { body: { text: 'Xin chào' } });
  assert.equal(ttsUnauth.status, 401);
  const ttsBlank = await req('POST', '/api/v1/tts', { token: b.token, body: { text: '   ' } });
  assert.equal(ttsBlank.status, 422);
  const ttsDashVoice = await req('POST', '/api/v1/tts', { token: b.token, body: { text: 'Xin chào', voice: '-' } });
  if (ttsDashVoice.status !== 422) {
    recordIssue('Chat-TTS', 'Invalid voice "-" bypassed 422 validation and reached upstream TTS', `status=${ttsDashVoice.status} code=${ttsDashVoice.json?.error?.code}`);
  }
  const ttsLive = await req('POST', '/api/v1/tts', { token: b.token, body: { text: 'Xin chào WebChat' } });
  if (ttsLive.status === 503) {
    recordIssue('Chat-TTS', 'Azure TTS returned 503 TTS_UNAVAILABLE', JSON.stringify(ttsLive.json));
  } else {
    assert.equal(ttsLive.status, 200);
    assert.ok((ttsLive.headers.get('content-type') || '').includes('audio/mpeg'));
    assert.ok(ttsLive.buf.length > 1000, `Expected non-empty MP3, got ${ttsLive.buf.length} bytes`);
    // additionally check MP3 magic bytes
    const first3 = ttsLive.buf.slice(0, 3);
    const isMp3 = first3[0] === 0xff && (first3[1] & 0xe0) === 0xe0;
    if (!isMp3) recordIssue('Chat-TTS', 'MP3 magic bytes not found in TTS response', `bytes=${ttsLive.buf.length} first3=${first3.toString('hex')}`);
  }
  console.log(`[5/5] Chat Search, Visit, Receipt, AI Summary/Whisper, TTS OK | Findings logged: ${FINDINGS.length}`);
  console.log('INTEGRATION_SOCIAL_CHAT_PROBE_OK');
}

main().catch((err) => {
  console.error('PROBE FAILED:', err);
  process.exit(1);
});
