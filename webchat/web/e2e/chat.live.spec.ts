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
  const message = (seq: number, text: string, sender = long, clientId = randomUUID()): Message => ({
    id: randomUUID(), conversation_id: conversationId, seq, sender,
    created_at: new Date().toISOString(), client_message_id: clientId, content: { type: 'text', text },
  });
  const messages = [message(10, 'Chào bạn'), message(11, 'Tin chưa đọc', lam), message(12, 'Hẹn gặp bạn')];
  if (historyRace) messages.push(message(++latest, 'Tin đến trong khi tải lịch sử', lam), message(++latest, 'Tin đến tiếp theo', lam));
  let resolveRead!: () => void;
  const initialReadDone = new Promise<void>(resolve => { resolveRead = resolve; });
  const unread = () => messages.filter(item => item.seq > lastRead && item.sender.id !== long.id);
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
    expect(route.request().postData()).toBeNull();
    const sources = unread();
    return route.fulfill({ json: {
      status: sources.length ? 'ready' : 'empty', summary: sources.length ? 'lam: Tin chưa đọc và tin vừa nhận.' : null,
      source_count: sources.length, omitted_count: 0, last_read_seq: lastRead, snapshot_seq: latest,
      source_from_seq: sources[0]?.seq ?? null, source_to_seq: sources.at(-1)?.seq ?? null,
    } });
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
    frames, readUpdates,
    socketCount: () => socketCount,
    closed: () => closed,
    receive(text: string) {
      const incoming = message(++latest, text, lam);
      messages.push(incoming);
      socket!.send(JSON.stringify({ type: 'message.created', message: incoming }));
      socket!.send(JSON.stringify({ type: 'message.created', message: incoming }));
    },
  };
}

async function openLiveChat(page: Page, expectedMessages = 3) {
  await page.goto('/#/login');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('long');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('example123');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByText('Đã kết nối', { exact: true })).toBeVisible();
  await expect(page.getByTestId('message')).toHaveCount(expectedMessages);
  await expect(page.getByText(/Prism không hỗ trợ WebSocket/)).toHaveCount(0);
}

test('native WebSocket authenticates, deduplicates ACK/push and keeps summary separate from read', async ({ page }) => {
  const server = await backendHarness(page);
  await openLiveChat(page);
  expect(server.frames[0].type).toBe('session.authenticate');
  expect(server.frames[1].type).toBe('conversation.subscribe');
  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await input.fill('Tin gửi qua WebSocket');
  await input.press('Enter');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect(page.getByTestId('pending-message')).toHaveCount(0);
  server.receive('Tin vừa nhận từ Lâm');
  await expect(page.getByTestId('message')).toHaveCount(5);
  await expect(page.getByText('2 tin văn bản chưa đọc', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Tóm tắt tin chưa đọc', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true })).toContainText('lam');
  expect(server.readUpdates).toEqual([]);
  await page.getByRole('button', { name: 'Đánh dấu đã đọc', exact: true }).click();
  await expect(page.getByText('Đã đọc đến tin 14', { exact: true })).toBeVisible();
  expect(server.readUpdates).toEqual([14]);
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

test('history newer than an earlier read snapshot updates unread and the markable sequence', async ({ page }) => {
  const server = await backendHarness(page, false, true);
  await openLiveChat(page, 5);
  await expect(page.getByText('3 tin văn bản chưa đọc', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Đánh dấu đã đọc', exact: true }).click();
  await expect(page.getByText('Đã đọc đến tin 14', { exact: true })).toBeVisible();
  expect(server.readUpdates).toEqual([14]);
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
