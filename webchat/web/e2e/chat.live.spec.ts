import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import type { Message } from '../src/lib/api';

const conversationId = 'c1000000-0000-4000-8000-000000000001';
const long = { id: 'a1000000-0000-4000-8000-000000000001', username: 'long' };
const lam = { id: 'a1000000-0000-4000-8000-000000000002', username: 'lam' };

async function backendHarness(page: Page, dropFirstSend = false, historyRace = false, denySubscription = false) {
  let latest = 12;
  let lastRead = 10;
  let socket: WebSocketRoute | undefined;
  let socketCount = 0;
  let closed = 0;
  const frames: Array<Record<string, unknown>> = [];
  const readUpdates: number[] = [];
  const openVisits = new Map<string, { lastReadSeq: number; snapshotSeq: number; unread: Message[] }>();
  const summaryRequests: Array<{ start_at: string; end_before: string; limit?: number }> = [];
  const queuedSubscribePushes: Message[] = [];
  const message = (seq: number, text: string, sender = long, clientId = randomUUID()): Message => ({
    id: randomUUID(), conversation_id: conversationId, seq, sender,
    created_at: new Date().toISOString(), client_message_id: clientId, content: { type: 'text', text },
  });
  const messages = [message(10, 'Chào bạn'), message(11, 'Tin chưa đọc', lam), message(12, 'Hẹn gặp bạn')];
  if (historyRace) messages.push(message(++latest, 'Tin đến trong khi tải lịch sử', lam), message(++latest, 'Tin đến tiếp theo', lam));
  let resolveRead!: () => void;
  const initialReadDone = new Promise<void>(resolve => { resolveRead = resolve; });
  const unread = () => messages.filter(item => item.seq > lastRead && item.sender.id !== long.id);
  await page.route('**/api/v1/auth/login', route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers().prefer).toBeUndefined();
    return route.fulfill({
      json: { access_token: 'live-token', token_type: 'Bearer', expires_in: 3600, user: long },
    });
  });
  await page.route('**/api/v1/users/me', route => {
    expect(route.request().method()).toBe('GET');
    expect(route.request().headers().prefer).toBeUndefined();
    expect(route.request().headers().authorization).toBe('Bearer live-token');
    return route.fulfill({ json: long });
  });
  await page.route(/\/api\/v1\/conversations(?:\?.*)?$/, route => {
    expect(route.request().headers().prefer).toBeUndefined();
    return route.fulfill({
      json: {
        items: [{ id: conversationId, type: 'direct', peer: lam, created_at: '2026-11-26T02:05:00Z' }],
        next_cursor: null,
      },
    });
  });
  await page.route('**/api/v1/conversations/*/messages?*', async route => {
    expect(route.request().headers().prefer).toBeUndefined();
    const url = new URL(route.request().url());
    const after = url.searchParams.get('after_seq');
    const before = url.searchParams.get('before_seq');
    const through = Number(url.searchParams.get('through_seq') ?? latest);
    const limit = Number(url.searchParams.get('limit') ?? 30);
    if (historyRace && after === null && before === null) {
      await initialReadDone;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const eligible = messages.filter(item => (after === null || item.seq > Number(after)) && (before === null || item.seq < Number(before)) && item.seq <= through)
      .sort((a, b) => after === null ? b.seq - a.seq : a.seq - b.seq);
    return route.fulfill({ json: { items: eligible.slice(0, limit), has_more: eligible.length > limit } });
  });
  let firstRead = true;
  let peerLastRead = 10;
  await page.route('**/read-state/open', async route => {
    expect(route.request().headers().prefer).toBeUndefined();
    expect(route.request().method()).toBe('POST');
    const visitId = route.request().postDataJSON()?.visit_id as string;
    expect(typeof visitId).toBe('string');
    const snapshot = historyRace && firstRead ? 12 : latest;
    firstRead = false;
    let captured = openVisits.get(visitId);
    if (!captured) {
      const eligibleUnread = unread().filter(item => item.seq <= snapshot);
      captured = { lastReadSeq: lastRead, snapshotSeq: snapshot, unread: eligibleUnread };
      openVisits.set(visitId, captured);
      lastRead = Math.max(lastRead, snapshot);
    }
    await route.fulfill({
      json: {
        last_read_seq: lastRead,
        latest_seq: latest,
        unread_text_count: unread().length,
        opened_unread_count: captured.unread.length,
      },
    });
    resolveRead();
  });
  await page.route('**/read-state/receipt', async route => {
    expect(route.request().method()).toBe('GET');
    await route.fulfill({ json: { peer_last_read_seq: peerLastRead } });
  });
  await page.route('**/read-state', async route => {
    expect(route.request().headers().prefer).toBeUndefined();
    if (route.request().method() === 'PUT') {
      const through = route.request().postDataJSON().through_seq;
      expect(through).toBeLessThanOrEqual(latest);
      readUpdates.push(through);
      lastRead = Math.max(lastRead, through);
    }
    const snapshot = historyRace && firstRead && route.request().method() === 'GET' ? 12 : latest;
    firstRead = false;
    await route.fulfill({ json: { last_read_seq: lastRead, latest_seq: snapshot, unread_text_count: unread().filter(item => item.seq <= snapshot).length } });
    resolveRead();
  });
  await page.route('**/unread-summary', route => {
    expect(route.request().headers().prefer).toBeUndefined();
    const rawBody = route.request().postData();
    const body = rawBody ? (JSON.parse(rawBody) as { visit_id?: string }) : null;
    const visit = body?.visit_id ? openVisits.get(body.visit_id) : undefined;
    const sources = visit ? visit.unread : unread();
    const snapshotSeq = visit ? visit.snapshotSeq : latest;
    const lastReadSeq = visit ? visit.lastReadSeq : lastRead;
    return route.fulfill({ json: {
      status: sources.length ? 'ready' : 'empty', summary: sources.length ? 'lam: Tin chưa đọc và tin vừa nhận.' : null,
      source_count: sources.length, omitted_count: 0, last_read_seq: lastReadSeq, snapshot_seq: snapshotSeq,
      source_from_seq: sources[0]?.seq ?? null, source_to_seq: sources.at(-1)?.seq ?? null,
    } });
  });
  await page.route('**/summary', route => {
    expect(route.request().headers().prefer).toBeUndefined();
    expect(route.request().method()).toBe('POST');
    const body = route.request().postDataJSON() as { start_at: string; end_before: string; limit?: number };
    summaryRequests.push(body);
    const startMs = Date.parse(body.start_at);
    const endMs = Date.parse(body.end_before);
    const matching = messages.filter(item => {
      const ts = Date.parse(item.created_at);
      return item.content.type === 'text' && ts >= startMs && ts < endMs;
    });
    return route.fulfill({
      json: {
        status: matching.length ? 'ready' : 'empty',
        summary: matching.length ? `Tóm tắt AI: ${matching.length} tin nhắn trong khoảng thời gian đã chọn.` : null,
        source_count: matching.length,
        omitted_count: 0,
      },
    });
  });
  await page.routeWebSocket('**/ws/v1/chat', route => {
    socket = route;
    socketCount += 1;
    expect(new URL(route.url()).search).toBe('');
    route.onClose(() => { closed += 1; });
    route.onMessage(async raw => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      if (frame.type === 'session.authenticate') {
        expect(frame.access_token).toBeTruthy();
        route.send(JSON.stringify({ type: 'session.ready', request_id: frame.request_id, user_id: long.id, session_id: randomUUID(), expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
      } else if (frame.type === 'conversation.subscribe') {
        expect(frame.conversation_id).toBe(conversationId);
        route.send(JSON.stringify(denySubscription
          ? { type: 'error', request_id: frame.request_id, code: 'CONVERSATION_NOT_FOUND', message: 'Không có quyền đọc hội thoại này.', retryable: false }
          : { type: 'conversation.subscribed', request_id: frame.request_id, conversation_id: conversationId, latest_seq: latest }));
        if (!denySubscription && queuedSubscribePushes.length) {
          for (const pushed of queuedSubscribePushes.splice(0)) {
            route.send(JSON.stringify({ type: 'message.created', message: pushed }));
          }
        }
      } else if (frame.type === 'conversation.unsubscribe') {
        route.send(JSON.stringify({ type: 'conversation.unsubscribed', request_id: frame.request_id, conversation_id: conversationId }));
      } else if (frame.type === 'message.send') {
        if (dropFirstSend && frames.filter(item => item.type === 'message.send').length === 1) {
          await route.close({ code: 1012, reason: 'test reconnect before commit' });
          return;
        }
        let stored = messages.find(item => item.client_message_id === frame.client_message_id);
        const replayed = !!stored;
        if (!stored) { stored = message(++latest, frame.content.text, long, frame.client_message_id); messages.push(stored); }
        route.send(JSON.stringify({ type: 'message.ack', request_id: frame.request_id, message: stored, replayed }));
        route.send(JSON.stringify({ type: 'message.created', message: stored }));
        route.send(JSON.stringify({ type: 'message.created', message: stored }));
      }
    });
  });
  return {
    frames, readUpdates, openVisits, summaryRequests,
    socketCount: () => socketCount,
    closed: () => closed,
    receive(text: string) {
      const incoming = message(++latest, text, lam);
      messages.push(incoming);
      socket!.send(JSON.stringify({ type: 'message.created', message: incoming }));
      socket!.send(JSON.stringify({ type: 'message.created', message: incoming }));
    },
    receiveAudio() {
      const incoming: Message = {
        id: randomUUID(),
        conversation_id: conversationId,
        seq: ++latest,
        sender: lam,
        created_at: new Date().toISOString(),
        client_message_id: randomUUID(),
        content: {
          type: 'audio',
          attachment: {
            id: randomUUID(),
            kind: 'audio',
            file_name: 'voice-note.webm',
            media_type: 'audio/webm',
            byte_size: 2048,
            duration_ms: 1500,
          },
        },
      };
      messages.push(incoming);
      socket!.send(JSON.stringify({ type: 'message.created', message: incoming }));
    },
    storeIncoming(text: string) {
      const incoming = message(++latest, text, lam);
      messages.push(incoming);
      return incoming;
    },
    queuePushOnNextSubscribe(msg: Message) {
      queuedSubscribePushes.push(msg);
    },
    async closeServerSocket(code = 1012, reason = 'forced disconnect') {
      await socket?.close({ code, reason });
    },
    markPeerRead(seq: number) {
      peerLastRead = Math.max(peerLastRead, seq);
      socket!.send(
        JSON.stringify({
          type: 'read_state.updated',
          conversation_id: conversationId,
          reader_id: lam.id,
          last_read_seq: peerLastRead,
        }),
      );
    },
  };
}

async function openLiveChat(page: Page, expectedMessages = 3) {
  await page.goto('/#/login');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('long');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('example123');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  const convPanel = page.getByTestId('conversation-panel');
  const lamItem = page.locator('.conversation-item', { hasText: 'lam' });
  await expect(lamItem).toBeVisible();
  if (!(await convPanel.isVisible())) {
    await lamItem.click();
  }
  await expect(convPanel).toBeVisible();
  await expect(page.getByText('Đã kết nối', { exact: true })).toBeVisible();
  await expect(page.getByTestId('message')).toHaveCount(expectedMessages);
}

test('native WebSocket authenticates, deduplicates ACK/push and keeps summary separate from read', async ({ page }) => {
  await page.route('**/api/v1/tts', route =>
    route.fulfill({
      status: 503,
      json: { request_id: 'req-tts', error: { code: 'TTS_UNAVAILABLE', message: 'Unavailable' } },
    }),
  );

  const server = await backendHarness(page);
  await openLiveChat(page);
  expect(server.frames[0].type).toBe('session.authenticate');
  expect(server.frames[1].type).toBe('conversation.subscribe');
  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await input.fill('Tin gửi qua WebSocket');
  await input.press('Enter');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect(page.getByTestId('pending-message')).toHaveCount(0);
  await expect(page.getByTestId('message-receipt')).toContainText('Đã nhận');
  await expect(page.getByRole('button', { name: 'Đánh dấu đã đọc' })).toHaveCount(0);
  server.receive('Tin vừa nhận từ Lâm');
  await expect(page.getByTestId('message')).toHaveCount(5);
  const summaryBtn = page.getByRole('button', { name: 'Tóm tắt tin chưa đọc', exact: true });
  await expect(summaryBtn).toContainText('Tóm tắt (');
  await summaryBtn.click();
  await expect(page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true })).toContainText('lam');
  expect(server.readUpdates).toEqual([]);

  await expect(page.getByTestId('tts-toggle')).toContainText('Tự đọc tin');
  await page.getByTestId('toggle-ai-summary').click();
  await expect(page.getByTestId('ai-summary-panel')).toBeVisible();
  await page.getByTestId('submit-ai-summary').click();
  await expect(page.getByTestId('ai-summary-result')).toContainText('Tóm tắt AI: 5 tin nhắn');
  expect(server.summaryRequests).toHaveLength(1);

  await page.getByRole('button', { name: 'Đăng xuất', exact: true }).click();
  await expect.poll(server.closed).toBeGreaterThan(0);
});

test('connection loss reauthenticates and replays the same client message id after resync', async ({ page }) => {
  const server = await backendHarness(page, true);
  await openLiveChat(page);
  await page.getByRole('textbox', { name: 'Tin nhắn', exact: true }).fill('Giữ nguyên mã khi gửi lại');
  await page.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveCount(4, { timeout: 15_000 });
  await expect(page.getByTestId('pending-message')).toHaveCount(0);
  expect(server.socketCount()).toBeGreaterThanOrEqual(2);
  const sends = server.frames.filter(frame => frame.type === 'message.send');
  expect(sends).toHaveLength(2);
  expect(sends[0].client_message_id).toBe(sends[1].client_message_id);
  expect(sends[0].request_id).not.toBe(sends[1].request_id);
  expect(sends[0].content).toEqual(sends[1].content);
  expect(server.frames.filter(frame => frame.type === 'session.authenticate')).toHaveLength(2);
});

test('history newer than an earlier read snapshot captures opened_unread_count and preserves visit summary', async ({ page }) => {
  const server = await backendHarness(page, false, true);
  await openLiveChat(page, 5);
  await expect.poll(() => [...server.openVisits.values()].map(visit => visit.unread.length), { timeout: 5_000 }).toEqual([1]);
  const summaryBtn = page.getByRole('button', { name: 'Tóm tắt tin chưa đọc', exact: true });
  await expect(summaryBtn).toContainText('Tóm tắt (1)');
  await summaryBtn.click();
  await expect(page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true })).toContainText('lam');
});

test('a rejected subscription keeps the draft and never creates an indefinitely sending message', async ({ page }) => {
  const server = await backendHarness(page, false, false, true);
  await page.goto('/#/login');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('long');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('example123');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Kết nối lại', exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await input.fill('Giữ lại bản nháp');
  await page.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click();
  await expect(input).toHaveValue('Giữ lại bản nháp');
  await expect(page.getByTestId('pending-message')).toHaveCount(0);
  expect(server.frames.filter(frame => frame.type === 'message.send')).toHaveLength(0);
  await expect(page.getByText('Chưa thể gửi tin lúc này. Nội dung được giữ lại để bạn thử lại.', { exact: true })).toBeVisible();
});

test('forced WebSocket disconnect while peer sends 5 consecutive messages backfills, merges buffered push frames and avoids duplicates', async ({ page }) => {
  await page.route('**/api/v1/tts', route =>
    route.fulfill({
      status: 503,
      json: { request_id: 'req-tts', error: { code: 'TTS_UNAVAILABLE', message: 'Unavailable' } },
    }),
  );

  const server = await backendHarness(page);
  await openLiveChat(page);

  await server.closeServerSocket();
  const missed = [
    server.storeIncoming('Tin bù 1'),
    server.storeIncoming('Tin bù 2'),
    server.storeIncoming('Tin bù 3'),
    server.storeIncoming('Tin bù 4'),
    server.storeIncoming('Tin bù 5'),
  ];
  server.queuePushOnNextSubscribe(missed[4]);

  await expect(page.getByText('Đã kết nối', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('message')).toHaveCount(8);
  const renderedTexts = await page.locator('[data-testid="message"] .message-bubble > p').allTextContents();
  expect(renderedTexts).toEqual([
    'Chào bạn',
    'Tin chưa đọc',
    'Hẹn gặp bạn',
    'Tin bù 1',
    'Tin bù 2',
    'Tin bù 3',
    'Tin bù 4',
    'Tin bù 5',
  ]);
  expect(server.socketCount()).toBeGreaterThanOrEqual(2);
});

test('clicking unread section summarizes unread messages and enabling auto-read replays unread peer messages without speaking own messages', async ({ page }) => {
  await page.addInitScript(() => {
    const spoken: string[] = [];
    (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken = spoken;
    class FakeUtterance {
      text: string;
      lang = '';
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text = '') { this.text = text; }
    }
    (window as unknown as { SpeechSynthesisUtterance: typeof FakeUtterance }).SpeechSynthesisUtterance = FakeUtterance;
    const synth = {
      paused: false,
      getVoices: () => [{ lang: 'vi-VN', name: 'VI', default: true, localService: true, voiceURI: 'vi-VN' }],
      resume: () => {},
      cancel: () => {},
      speak: (u: FakeUtterance) => {
        spoken.push(u.text);
        window.setTimeout(() => u.onend?.(), 20);
      },
    };
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, get: () => synth });
  });

  await page.route('**/api/v1/tts', route =>
    route.fulfill({
      status: 503,
      json: { request_id: 'req-tts', error: { code: 'TTS_UNAVAILABLE', message: 'Unavailable' } },
    }),
  );

  const server = await backendHarness(page);
  await openLiveChat(page);

  const unreadDivider = page.getByTestId('unread-divider');
  await expect(unreadDivider).toBeVisible();
  await expect(page.locator('.message-row.message-unread')).toHaveCount(1);
  await expect(unreadDivider).toContainText('Đoạn chưa đọc (1 tin)');
  await unreadDivider.click();

  await expect(page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true })).toContainText('lam');
  expect(server.readUpdates).toEqual([]);

  await page.getByTestId('tts-toggle').click();
  await expect(page.getByTestId('tts-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken ?? []))
    .toEqual(['Tin chưa đọc']);

  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await input.fill('Tin mới của bản thân');
  await input.press('Enter');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect(page.locator('.message-row.message-unread')).toHaveCount(0);
  await expect(unreadDivider).toBeHidden();
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken ?? [])).toEqual([
    'Tin chưa đọc',
  ]);
});

test('transitions receipt from Đã nhận to Đã đọc on peer read and auto-plays unread messages when reopening a TTS-enabled room', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'webchat.tts.v1',
      JSON.stringify({ 'a1000000-0000-4000-8000-000000000001:c1000000-0000-4000-8000-000000000001': true }),
    );
    const spoken: string[] = [];
    (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken = spoken;
    class FakeUtterance {
      text: string;
      lang = '';
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text = '') { this.text = text; }
    }
    (window as unknown as { SpeechSynthesisUtterance: typeof FakeUtterance }).SpeechSynthesisUtterance = FakeUtterance;
    const synth = {
      paused: false,
      getVoices: () => [{ lang: 'vi-VN', name: 'VI', default: true, localService: true, voiceURI: 'vi-VN' }],
      resume: () => {},
      cancel: () => {},
      speak: (u: FakeUtterance) => {
        spoken.push(u.text);
        window.setTimeout(() => u.onend?.(), 20);
      },
    };
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, get: () => synth });
  });

  await page.route('**/api/v1/tts', route =>
    route.fulfill({
      status: 503,
      json: { request_id: 'req-tts', error: { code: 'TTS_UNAVAILABLE', message: 'Unavailable' } },
    }),
  );

  const server = await backendHarness(page);
  await openLiveChat(page);

  // Reopening room with TTS already enabled auto-plays unread peer message without clicking tts-toggle.
  await expect(page.getByTestId('tts-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken ?? []))
    .toEqual(['Tin chưa đọc']);

  // Sending a new own message shows Đã nhận until peer reads it, then transitions to Đã đọc.
  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await input.fill('Tin mới kiểm tra đã đọc');
  await input.press('Enter');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect(page.getByTestId('message-receipt')).toContainText('Đã nhận');

  server.markPeerRead(13);
  await expect(page.getByTestId('message-receipt')).toContainText('Đã đọc');

  // Leaving right after a live message is spoken (before 600ms markRead) and returning must not replay it twice.
  server.receive('Tin live phát một lần');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken ?? []))
    .toEqual(['Tin chưa đọc', 'Tin live phát một lần']);

  await page.getByRole('button', { name: 'Bạn bè', exact: true }).click();
  await page.getByRole('button', { name: 'Tin nhắn', exact: true }).click();
  await page.locator('.conversation-item', { hasText: 'lam' }).click();
  await expect(page.getByText('Đã kết nối', { exact: true })).toBeVisible();
  await expect.poll(() => server.openVisits.size).toBe(2);
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => (window as unknown as { __ttsSpoken?: string[] }).__ttsSpoken ?? [])).toEqual([
    'Tin chưa đọc',
    'Tin live phát một lần',
  ]);

  server.receiveAudio();
  await expect(page.getByTestId('audio-attachment')).toBeVisible();
  await expect(page.getByTestId('unread-divider')).toContainText('Đoạn chưa đọc (1 tin)');
  await expect.poll(() => server.readUpdates).toContain(15);
});

test('clears unread highlight border when dismissing summary or leaving and reopening conversation', async ({ page }) => {
  const server = await backendHarness(page);
  await openLiveChat(page);

  await expect(page.locator('.message-row.message-unread')).toHaveCount(1);
  await expect(page.getByTestId('unread-divider')).toBeVisible();

  await page.getByRole('button', { name: 'Bạn bè', exact: true }).click();
  await page.getByRole('button', { name: 'Tin nhắn', exact: true }).click();
  await page.locator('.conversation-item', { hasText: 'lam' }).click();
  await expect(page.getByText('Đã kết nối', { exact: true })).toBeVisible();
  await expect.poll(() => server.openVisits.size).toBe(2);
  await expect(page.locator('.message-row.message-unread')).toHaveCount(0);
  await expect(page.getByTestId('unread-divider')).toBeHidden();

  server.receive('Tin mới lần 2');
  await expect(page.locator('.message-row.message-unread')).toHaveCount(1);
  await page.getByTestId('unread-divider').click();
  await expect(page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Đóng bản tóm tắt', exact: true }).click();
  await expect(page.locator('.message-row.message-unread')).toHaveCount(0);
  await expect(page.getByTestId('unread-divider')).toBeHidden();
});

test('supports Google OAuth disabled error and callback exchange sign-in', async ({ page }) => {
  await backendHarness(page);
  await page.route('**/api/v1/auth/google/start', route =>
    route.fulfill({
      status: 501,
      json: { error: { code: 'GOOGLE_DISABLED', message: 'Disabled' } },
    }),
  );

  await page.goto('/#/login');
  await page.getByTestId('google-login-button').click();
  await expect(page.getByRole('alert')).toContainText('Đăng nhập Google chưa được bật trên máy chủ.');

  let exchangedPayload: { code?: string; state?: string } | null = null;
  await page.route('**/api/v1/auth/google/exchange', async route => {
    exchangedPayload = route.request().postDataJSON() as { code?: string; state?: string };
    await route.fulfill({
      json: { access_token: 'live-token', token_type: 'Bearer', expires_in: 3600, user: long },
    });
  });

  await page.goto('/auth/google/callback?code=demo-code&state=demo-state');
  await expect(page.getByTestId('conversation-panel')).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  expect(exchangedPayload).toEqual({ code: 'demo-code', state: 'demo-state' });
});
