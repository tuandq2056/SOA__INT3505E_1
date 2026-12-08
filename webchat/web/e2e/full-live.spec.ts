import { expect, test } from '@playwright/test';

/**
 * Full Live UI E2E (No Mock):
 * Runs 2 real browser contexts end-to-end through Vite (live mode) -> Nginx Gateway
 * -> Identity + Social + Chat (REST & WebSocket) + PostgreSQL.
 */
test.describe('Full Live UI E2E (No Mock)', () => {
  test.skip(!process.env.WEBCHAT_LIVE_GATEWAY_URL, 'Set WEBCHAT_LIVE_GATEWAY_URL to run against real backend');

  test('register, login verify, friend request, open direct room, realtime chat, reload & scroll older messages', async ({ browser }) => {
    test.setTimeout(90_000);
    const suffix = Date.now().toString().slice(-6);
    const userA = `ui_a_${suffix}`;
    const userB = `ui_b_${suffix}`;
    const password = 'example123';

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      // 1. User A registers & auto-logs in -> lands in chat workspace (/users/me verified)
      await pageA.goto('/#/register');
      await pageA.getByLabel('Tên đăng nhập', { exact: true }).fill(userA);
      await pageA.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageA.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await pageA.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
      await expect(pageA.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(pageA.locator('.sidebar-account')).toContainText(userA);

      // 2. User B registers & logs out then logs back in to verify login flow explicitly
      await pageB.goto('/#/register');
      await pageB.getByLabel('Tên đăng nhập', { exact: true }).fill(userB);
      await pageB.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageB.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await pageB.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
      await expect(pageB.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });

      await pageB.getByRole('button', { name: 'Đăng xuất', exact: true }).click();
      await pageB.getByRole('link', { name: 'Đăng nhập', exact: true }).first().click();
      await expect(pageB.getByRole('button', { name: 'Đăng nhập', exact: true })).toBeVisible();
      await pageB.getByLabel('Tên đăng nhập', { exact: true }).fill(userB);
      await pageB.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageB.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
      await expect(pageB.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(pageB.locator('.sidebar-account')).toContainText(userB);

      // 3. User A looks up User B (case-insensitive) & sends friend invitation
      await pageA.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelA = pageA.locator('.friends-panel');
      await panelA.getByRole('tab', { name: 'Tìm bạn', exact: true }).click();
      await panelA.getByLabel('Username của bạn bè', { exact: true }).fill(userB.toUpperCase());
      await panelA.getByRole('button', { name: 'Tìm kiếm', exact: true }).click();
      await expect(panelA.locator('.friend-search-result')).toContainText(`@${userB}`);
      await panelA.getByRole('button', { name: 'Kết bạn', exact: true }).click();
      await expect(panelA.getByRole('status')).toContainText(`Đã gửi lời mời kết bạn đến @${userB}`);

      // 4. User B sees incoming request count badge, accepts friend invitation & verifies friendship
      await pageB.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelB = pageB.locator('.friends-panel');
      await expect(panelB.getByTestId('incoming-requests-badge')).toHaveText('1', { timeout: 10_000 });
      await panelB.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
      await expect(panelB.getByTestId('request-row')).toContainText(userA);
      await panelB.getByRole('button', { name: `Chấp nhận lời mời từ ${userA}`, exact: true }).click();
      await expect(panelB.getByRole('status')).toContainText(`Bạn và @${userA} đã trở thành bạn bè`);
      await expect(panelB.getByTestId('incoming-requests-badge')).toHaveCount(0);
      await panelB.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
      await expect(panelB.getByTestId('friend-row')).toContainText(userA);

      // User B switches back to Messages WITHOUT reloading; new friend conversation appears automatically
      await pageB.getByRole('button', { name: 'Tin nhắn', exact: true }).click();
      await expect(pageB.locator('.conversation-list')).toContainText(userA, { timeout: 10_000 });

      // 5. User A sees User B in Friends list & opens direct chat room with User B
      await panelA.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
      await expect(panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true })).toBeVisible({ timeout: 10_000 });
      await panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true }).click();

      const convPanelA = pageA.getByTestId('conversation-panel');
      await expect(convPanelA).toBeVisible();
      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      const convPanelB = pageB.getByTestId('conversation-panel');
      if (!(await convPanelB.isVisible())) {
        await pageB.locator('.conversation-item', { hasText: userA }).click();
      }
      await expect(convPanelB).toBeVisible();
      await expect(convPanelB.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      // 6. Send & Receive realtime messages (31 from A + 1 from B = 32 > page size 30)
      const draftA = convPanelA.getByLabel('Tin nhắn', { exact: true });
      const draftB = convPanelB.getByLabel('Tin nhắn', { exact: true });

      await draftA.fill('Tin 1: Xin chào realtime từ A');
      await draftA.press('Enter');
      await expect(convPanelA.locator('[data-testid="message"][data-own="true"]')).toContainText(['Tin 1: Xin chào realtime từ A']);
      await expect(convPanelB.locator('[data-testid="message"][data-own="false"]')).toContainText(['Tin 1: Xin chào realtime từ A'], { timeout: 10_000 });

      await draftB.fill('Chào A, B nhận được tin rồi');
      await draftB.press('Enter');
      await expect(convPanelA.locator('[data-testid="message"][data-own="false"]')).toContainText(['Chào A, B nhận được tin rồi'], { timeout: 10_000 });

      // Send 30 more messages from A so total exceeds page size 30
      for (let i = 2; i <= 31; i++) {
        await draftA.fill(`Tin ${i} từ A`);
        await draftA.press('Enter');
      }
      await expect(convPanelA.getByTestId('pending-message')).toHaveCount(0, { timeout: 15_000 });
      await expect(convPanelB.locator('[data-testid="message"]').last()).toContainText('Tin 31 từ A', { timeout: 15_000 });

      // 7. Verify viewport does NOT stretch vertically (>30 messages scroll inside .message-area only)
      const layoutMetrics = await pageB.evaluate(() => {
        const area = document.querySelector('.message-area') as HTMLElement | null;
        return {
          docScrollHeight: document.documentElement.scrollHeight,
          winInnerHeight: window.innerHeight,
          areaScrollHeight: area?.scrollHeight ?? 0,
          areaClientHeight: area?.clientHeight ?? 0,
        };
      });
      expect(layoutMetrics.docScrollHeight).toBeLessThanOrEqual(layoutMetrics.winInnerHeight + 1);
      expect(layoutMetrics.areaScrollHeight).toBeGreaterThan(layoutMetrics.areaClientHeight);
      await expect(convPanelA.getByTestId('message-receipt')).toContainText('Đã đọc', { timeout: 10_000 });
      await expect(convPanelB.getByTestId('message-receipt')).toContainText('Đã đọc', { timeout: 10_000 });
      await expect(convPanelB.getByRole('button', { name: 'Đánh dấu đã đọc' })).toHaveCount(0);

      // 8. User B reloads page -> views latest 30, scrolls .message-area scrollbar up to top to auto-paginate older messages (before_seq)
      await pageB.reload();
      await expect(pageB.locator('.conversation-item', { hasText: userA })).toBeVisible({ timeout: 10_000 });
      await pageB.locator('.conversation-item', { hasText: userA }).click();
      await expect(convPanelB.locator('[data-testid="message"]').last()).toContainText('Tin 31 từ A', { timeout: 10_000 });

      await expect(convPanelB.getByRole('button', { name: 'Xem tin nhắn trước đó', exact: true })).toBeVisible();
      await convPanelB.locator('.message-area').evaluate((el: HTMLElement) => {
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      });
      await expect(convPanelB.locator('.message-list[aria-label="Lịch sử tin nhắn"]')).toContainText('Tin 1: Xin chào realtime từ A', { timeout: 10_000 });
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test('forced WebSocket disconnect while peer sends 5 consecutive messages recovers full ordered timeline without duplicates (#24)', async ({ browser }) => {
    test.setTimeout(90_000);
    const suffix = `${Date.now().toString().slice(-5)}_${Math.random().toString(36).slice(2, 5)}`;
    const userA = `ui_a_${suffix}`;
    const userB = `ui_b_${suffix}`;
    const password = 'example123';

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    await pageA.addInitScript(() => {
      const NativeWS = window.WebSocket;
      const ctrl: { blocked: boolean; sockets: WebSocket[] } = { blocked: false, sockets: [] };
      (window as unknown as { __wsTestControl: typeof ctrl }).__wsTestControl = ctrl;
      const WrappedWebSocket = function (url: string | URL, protocols?: string | string[]) {
        if (ctrl.blocked) {
          throw new Error('Simulated WebSocket outage');
        }
        const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
        ctrl.sockets.push(ws);
        return ws;
      } as unknown as typeof WebSocket;
      WrappedWebSocket.prototype = NativeWS.prototype;
      Object.defineProperties(WrappedWebSocket, {
        CONNECTING: { value: NativeWS.CONNECTING },
        OPEN: { value: NativeWS.OPEN },
        CLOSING: { value: NativeWS.CLOSING },
        CLOSED: { value: NativeWS.CLOSED },
      });
      window.WebSocket = WrappedWebSocket;
    });

    try {
      // 1. Register User A and User B
      await pageA.goto('/#/register');
      await pageA.getByLabel('Tên đăng nhập', { exact: true }).fill(userA);
      await pageA.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageA.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await pageA.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
      await expect(pageA.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });

      await pageB.goto('/#/register');
      await pageB.getByLabel('Tên đăng nhập', { exact: true }).fill(userB);
      await pageB.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageB.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await pageB.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
      await expect(pageB.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });

      // 2. Friend request & accept
      await pageA.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelA = pageA.locator('.friends-panel');
      await panelA.getByRole('tab', { name: 'Tìm bạn', exact: true }).click();
      await panelA.getByLabel('Username của bạn bè', { exact: true }).fill(userB);
      await panelA.getByRole('button', { name: 'Tìm kiếm', exact: true }).click();
      await expect(panelA.locator('.friend-search-result')).toContainText(`@${userB}`);
      await panelA.getByRole('button', { name: 'Kết bạn', exact: true }).click();
      await expect(panelA.getByRole('status')).toContainText(`Đã gửi lời mời kết bạn đến @${userB}`);

      await pageB.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelB = pageB.locator('.friends-panel');
      await panelB.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
      await expect(panelB.getByTestId('request-row')).toContainText(userA);
      await panelB.getByRole('button', { name: `Chấp nhận lời mời từ ${userA}`, exact: true }).click();
      await expect(panelB.getByRole('status')).toContainText(`Bạn và @${userA} đã trở thành bạn bè`);

      // 3. Open direct conversation on both A and B
      await panelA.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
      await pageA.getByRole('button', { name: 'Tải lại danh sách bạn bè hoặc lời mời', exact: true }).click();
      await expect(panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true })).toBeVisible({ timeout: 10_000 });
      await panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true }).click();

      const convPanelA = pageA.getByTestId('conversation-panel');
      await expect(convPanelA).toBeVisible();
      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      await pageB.reload();
      await expect(pageB.locator('.conversation-list')).toContainText(userA, { timeout: 10_000 });
      await pageB.locator('.conversation-item', { hasText: userA }).click();
      const convPanelB = pageB.getByTestId('conversation-panel');
      await expect(convPanelB).toBeVisible();
      await expect(convPanelB.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      // 4. User A sends 1 initial message before forced disconnect
      const draftA = convPanelA.getByLabel('Tin nhắn', { exact: true });
      await draftA.fill('Tin gốc trước khi rớt mạng');
      await draftA.press('Enter');
      await expect(convPanelA.getByTestId('message')).toHaveCount(1, { timeout: 10_000 });
      await expect(convPanelB.getByTestId('message')).toHaveCount(1, { timeout: 10_000 });

      // 5. Force-sever User A's WebSocket and block reconnect attempts
      await pageA.evaluate(() => {
        const ctrl = (window as unknown as { __wsTestControl: { blocked: boolean; sockets: WebSocket[] } }).__wsTestControl;
        ctrl.blocked = true;
        for (const ws of ctrl.sockets) {
          try {
            ws.close();
          } catch {
            // ignore already closed socket
          }
        }
      });
      await expect(convPanelA.locator('.chat-connection-label')).not.toHaveText('Đã kết nối', { timeout: 10_000 });

      // 6. While User A is disconnected, User B sends 5 consecutive messages
      const draftB = convPanelB.getByLabel('Tin nhắn', { exact: true });
      for (let i = 1; i <= 5; i++) {
        await draftB.fill(`Tin liên tiếp ${i}`);
        await draftB.press('Enter');
      }
      await expect(convPanelB.getByTestId('pending-message')).toHaveCount(0, { timeout: 15_000 });
      await expect(convPanelB.getByTestId('message')).toHaveCount(6, { timeout: 15_000 });

      // 7. Restore User A's network and verify full ordered recovery without duplicates
      await pageA.evaluate(() => {
        (window as unknown as { __wsTestControl: { blocked: boolean } }).__wsTestControl.blocked = false;
      });
      const reconnectBtn = convPanelA.getByRole('button', { name: 'Kết nối lại', exact: true });
      if (await reconnectBtn.isVisible()) {
        await reconnectBtn.click();
      }

      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 15_000 });
      await expect(convPanelA.getByTestId('message')).toHaveCount(6, { timeout: 15_000 });

      const renderedTexts = await convPanelA.locator('[data-testid="message"] .message-bubble > p').allTextContents();
      expect(renderedTexts).toEqual([
        'Tin gốc trước khi rớt mạng',
        'Tin liên tiếp 1',
        'Tin liên tiếp 2',
        'Tin liên tiếp 3',
        'Tin liên tiếp 4',
        'Tin liên tiếp 5',
      ]);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test('3-person group chat, Vietnamese diacritic search, file & voice-recorder audio attachments, and TTS with room-switch stop (Week 15)', async ({ browser, request }) => {
    test.setTimeout(360_000);
    const gateway = process.env.WEBCHAT_LIVE_GATEWAY_URL!.trim().replace(/\/+$/, '');
    const suffix = `${Date.now().toString().slice(-5)}_${Math.random().toString(36).slice(2, 5).padEnd(3, '0')}`;
    const userA = `w15_a_${suffix}`;
    const userB = `w15_b_${suffix}`;
    const userC = `w15_c_${suffix}`;
    const userD = `w15_d_${suffix}`;
    const password = 'example123';

    interface TtsSpokenEntry {
      text: string;
      lang: string;
      voiceLang: string | null;
    }
    interface TtsTestState {
      spoken: TtsSpokenEntry[];
      cancelCount: number;
      speaking: boolean;
      audioPlayCount: number;
      audioPlaying: boolean;
    }

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    await pageA.addInitScript(() => {
      interface FakeVoice {
        lang: string;
        name: string;
        default: boolean;
        localService: boolean;
        voiceURI: string;
      }

      const ttsState: TtsTestState = {
        spoken: [],
        cancelCount: 0,
        speaking: false,
        audioPlayCount: 0,
        audioPlaying: false,
      };
      (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState = ttsState;

      const origAudioPlay = HTMLMediaElement.prototype.play;
      const origAudioPause = HTMLMediaElement.prototype.pause;
      HTMLMediaElement.prototype.play = function () {
        if (this instanceof HTMLAudioElement && this.src.startsWith('blob:')) {
          ttsState.audioPlayCount += 1;
          ttsState.audioPlaying = true;
          this.addEventListener('ended', () => {
            ttsState.audioPlaying = false;
          }, { once: true });
          return Promise.resolve();
        }
        return origAudioPlay.apply(this);
      };
      HTMLMediaElement.prototype.pause = function () {
        if (this instanceof HTMLAudioElement && this.src.startsWith('blob:')) {
          ttsState.audioPlaying = false;
        }
        return origAudioPause.apply(this);
      };

      let activeTimer: number | null = null;
      let activeUtterance: PatchedUtterance | null = null;
      const fakeVoices: FakeVoice[] = [
        { lang: 'en-US', name: 'English', default: true, localService: true, voiceURI: 'en-US' },
        { lang: 'vi-VN', name: 'Vietnamese', default: false, localService: true, voiceURI: 'vi-VN' },
      ];

      class PatchedUtterance {
        text: string;
        lang: string;
        voice: FakeVoice | null;
        onend: (() => void) | null;
        onerror: (() => void) | null;

        constructor(text = '') {
          this.text = text;
          this.lang = '';
          this.voice = null;
          this.onend = null;
          this.onerror = null;
        }
      }

      (window as unknown as { SpeechSynthesisUtterance: typeof PatchedUtterance }).SpeechSynthesisUtterance =
        PatchedUtterance;

      const fakeSynthesis = {
        paused: false,
        speaking: false,
        pending: false,
        getVoices: () => fakeVoices,
        resume: () => {
          fakeSynthesis.paused = false;
        },
        cancel: () => {
          ttsState.cancelCount += 1;
          ttsState.speaking = false;
          fakeSynthesis.speaking = false;
          if (activeTimer !== null) {
            window.clearTimeout(activeTimer);
            activeTimer = null;
          }
          activeUtterance = null;
        },
        speak: (utterance: PatchedUtterance) => {
          if (activeTimer !== null) {
            window.clearTimeout(activeTimer);
            activeTimer = null;
          }
          ttsState.spoken.push({
            text: utterance.text,
            lang: utterance.lang,
            voiceLang: utterance.voice ? utterance.voice.lang : null,
          });
          ttsState.speaking = true;
          fakeSynthesis.speaking = true;
          activeUtterance = utterance;
          activeTimer = window.setTimeout(() => {
            if (activeUtterance === utterance) {
              ttsState.speaking = false;
              fakeSynthesis.speaking = false;
              activeUtterance = null;
              if (typeof utterance.onend === 'function') utterance.onend();
            }
          }, 2500);
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      };

      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        get: () => fakeSynthesis,
      });

      if (!navigator.mediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {} });
      }
      navigator.mediaDevices.getUserMedia = async () => {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          await ctx.resume().catch(() => {});
        }
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0.2;
        const dest = ctx.createMediaStreamDestination();
        osc.frequency.value = 440;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        for (const track of dest.stream.getTracks()) {
          const origStop = track.stop.bind(track);
          track.stop = () => {
            origStop();
            try {
              osc.stop();
            } catch {
              // ignore stopped oscillator
            }
            try {
              void ctx.close();
            } catch {
              // ignore closed context
            }
          };
        }
        return dest.stream;
      };
    });

    try {
      // 1. Register userA (pageA), userB (pageB), and userC (via real Gateway REST)
      await pageA.goto('/#/register');
      await pageA.getByLabel('Tên đăng nhập', { exact: true }).fill(userA);
      await pageA.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageA.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await pageA.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
      await expect(pageA.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });

      await pageB.goto('/#/register');
      await pageB.getByLabel('Tên đăng nhập', { exact: true }).fill(userB);
      await pageB.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await pageB.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await pageB.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
      await expect(pageB.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible({ timeout: 15_000 });

      const regCRes = await request.post(`${gateway}/api/v1/auth/register`, {
        data: { username: userC, password },
      });
      expect(regCRes.status()).toBe(201);

      const loginCRes = await request.post(`${gateway}/api/v1/auth/login`, {
        data: { username: userC, password },
      });
      expect(loginCRes.status()).toBe(200);
      const { access_token: tokenC } = (await loginCRes.json()) as { access_token: string };

      const lookupARes = await request.get(`${gateway}/api/v1/users/by-username/${encodeURIComponent(userA)}`, {
        headers: { Authorization: `Bearer ${tokenC}` },
      });
      expect(lookupARes.status()).toBe(200);
      const userAInfo = (await lookupARes.json()) as { id: string; username: string };

      const reqCRes = await request.post(`${gateway}/api/v1/friend-requests`, {
        headers: { Authorization: `Bearer ${tokenC}` },
        data: { recipient_id: userAInfo.id },
      });
      expect(reqCRes.status()).toBe(201);

      // Register userD (friend of userA) to verify adding friends into an existing group
      const regDRes = await request.post(`${gateway}/api/v1/auth/register`, {
        data: { username: userD, password },
      });
      expect(regDRes.status()).toBe(201);
      const loginDRes = await request.post(`${gateway}/api/v1/auth/login`, {
        data: { username: userD, password },
      });
      expect(loginDRes.status()).toBe(200);
      const { access_token: tokenD } = (await loginDRes.json()) as { access_token: string };
      const reqDRes = await request.post(`${gateway}/api/v1/friend-requests`, {
        headers: { Authorization: `Bearer ${tokenD}` },
        data: { recipient_id: userAInfo.id },
      });
      expect(reqDRes.status()).toBe(201);

      // userA accepts userC and sends friend request to userB
      await pageA.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelA = pageA.locator('.friends-panel');
      await expect(panelA.getByTestId('incoming-requests-badge')).toHaveText('2', { timeout: 10_000 });
      await panelA.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
      await expect(panelA.getByTestId('request-row')).toHaveCount(2, { timeout: 10_000 });
      await panelA.getByRole('button', { name: `Chấp nhận lời mời từ ${userC}`, exact: true }).click();
      await expect(panelA.getByRole('status')).toContainText(`Bạn và @${userC} đã trở thành bạn bè`);
      await panelA.getByRole('button', { name: `Chấp nhận lời mời từ ${userD}`, exact: true }).click();
      await expect(panelA.getByRole('status')).toContainText(`Bạn và @${userD} đã trở thành bạn bè`);

      await panelA.getByRole('tab', { name: 'Tìm bạn', exact: true }).click();
      await panelA.getByLabel('Username của bạn bè', { exact: true }).fill(userB);
      await panelA.getByRole('button', { name: 'Tìm kiếm', exact: true }).click();
      await expect(panelA.locator('.friend-search-result')).toContainText(`@${userB}`);
      await panelA.getByRole('button', { name: 'Kết bạn', exact: true }).click();
      await expect(panelA.getByRole('status')).toContainText(`Đã gửi lời mời kết bạn đến @${userB}`);

      // userB accepts userA and returns to Messages
      await pageB.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelB = pageB.locator('.friends-panel');
      await expect(panelB.getByTestId('incoming-requests-badge')).toHaveText('1', { timeout: 10_000 });
      await panelB.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
      await expect(panelB.getByTestId('request-row')).toContainText(userA);
      await panelB.getByRole('button', { name: `Chấp nhận lời mời từ ${userA}`, exact: true }).click();
      await expect(panelB.getByRole('status')).toContainText(`Bạn và @${userA} đã trở thành bạn bè`);

      await pageB.getByRole('button', { name: 'Tin nhắn', exact: true }).click();
      await expect(pageB.locator('.conversation-list')).toContainText(userA, { timeout: 10_000 });
      const convPanelB = pageB.getByTestId('conversation-panel');
      if (!(await convPanelB.isVisible())) {
        await pageB
          .locator('.conversation-list .conversation-item')
          .filter({ has: pageB.locator('strong').getByText(userA, { exact: true }) })
          .click();
      }
      await expect(convPanelB).toBeVisible();
      await expect(convPanelB.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      // userA opens direct conversation with userB first so a second room exists in .conversation-list
      await panelA.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
      await pageA.getByRole('button', { name: 'Tải lại danh sách bạn bè hoặc lời mời', exact: true }).click();
      await expect(panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(panelA.getByTestId('friend-row').filter({ hasText: userC })).toBeVisible({ timeout: 10_000 });
      await panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true }).click();

      const convPanelA = pageA.getByTestId('conversation-panel');
      await expect(convPanelA).toBeVisible();
      await expect(convPanelA.locator('.chat-heading-title h2')).toHaveText(userB);
      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });
      const directRoomItemA = pageA
        .locator('.conversation-list .conversation-item')
        .filter({ has: pageA.locator('strong').getByText(userB, { exact: true }) });
      await expect(directRoomItemA).toBeVisible();

      // 2. Create 3-person Group via UI and verify members dialog
      await pageA.getByTestId('open-create-group').click();
      const createDialog = pageA.locator('dialog.group-create-dialog');
      await expect(createDialog).toBeVisible();
      await createDialog.locator('#group-name').fill('Nhóm Đồ Án Tuần 15');

      const optionB = createDialog.getByTestId('group-friend-option').filter({ hasText: userB });
      const optionC = createDialog.getByTestId('group-friend-option').filter({ hasText: userC });
      await expect(optionB).toBeVisible({ timeout: 10_000 });
      await expect(optionC).toBeVisible({ timeout: 10_000 });
      await optionB.locator('input[type="checkbox"]').check();
      await optionC.locator('input[type="checkbox"]').check();
      await createDialog.getByRole('button', { name: 'Tạo nhóm', exact: true }).click();

      await expect(createDialog).toBeHidden({ timeout: 10_000 });
      await expect(convPanelA.locator('.chat-heading-title h2')).toHaveText('Nhóm Đồ Án Tuần 15');
      await expect(convPanelA.locator('.chat-heading-title p')).toHaveText('3 thành viên');
      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      await convPanelA.getByTestId('open-group-members').click();
      const membersDialog = pageA.locator('dialog.group-members-dialog');
      await expect(membersDialog).toBeVisible();
      await expect(membersDialog.getByTestId('group-member-row')).toHaveCount(3, { timeout: 10_000 });
      await expect(membersDialog).toContainText(userA);
      await expect(membersDialog).toContainText(userB);
      await expect(membersDialog).toContainText(userC);
      await membersDialog.getByRole('button', { name: 'Đóng danh sách thành viên', exact: true }).click();
      await expect(membersDialog).toBeHidden();

      // 2b. Add another friend (userD) after the group was created
      await convPanelA.getByTestId('open-add-group-members').click();
      const addMembersDialog = pageA.locator('dialog.add-group-members-dialog');
      await expect(addMembersDialog).toBeVisible();
      const optionD = addMembersDialog.getByTestId('add-group-friend-option').filter({ hasText: userD });
      await expect(optionD).toBeVisible({ timeout: 10_000 });
      await optionD.locator('input[type="checkbox"]').check();
      await addMembersDialog.getByTestId('submit-add-group-members').click();
      await expect(addMembersDialog).toBeHidden({ timeout: 10_000 });
      await expect(convPanelA.locator('.chat-heading-title p')).toHaveText('4 thành viên');

      // 3. Vietnamese diacritic message search
      const draftA = convPanelA.getByLabel('Tin nhắn', { exact: true });
      await draftA.fill('Báo cáo kiến trúc hướng dịch vụ tuần 15');
      await draftA.press('Enter');
      await draftA.fill('Tin thảo luận thông thường');
      await draftA.press('Enter');
      await expect(convPanelA.getByTestId('pending-message')).toHaveCount(0, { timeout: 10_000 });
      await expect(convPanelA.getByTestId('message')).toHaveCount(2, { timeout: 10_000 });
      await expect(convPanelA.getByTestId('message-receipt')).toContainText('Đã nhận');

      const groupRoomItemB = pageB
        .locator('.conversation-list .conversation-item')
        .filter({ has: pageB.locator('strong').getByText('Nhóm Đồ Án Tuần 15', { exact: true }) });
      await expect(groupRoomItemB).toBeVisible({ timeout: 15_000 });
      await groupRoomItemB.click();

      await expect(convPanelB.locator('.chat-heading-title h2')).toHaveText('Nhóm Đồ Án Tuần 15');
      await expect(convPanelB.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });
      await expect(convPanelB.getByTestId('message')).toHaveCount(2, { timeout: 10_000 });
      await expect(convPanelA.getByTestId('message-receipt')).toContainText('Đã đọc', { timeout: 10_000 });
      await expect(convPanelB.locator('.message-list[aria-label="Lịch sử tin nhắn"]')).toContainText('Báo cáo kiến trúc hướng dịch vụ tuần 15');
      await expect(convPanelB.locator('.message-list[aria-label="Lịch sử tin nhắn"]')).toContainText('Tin thảo luận thông thường');

      await convPanelB.getByTestId('toggle-message-search').click();
      const searchInputB = convPanelB.getByLabel('Từ khóa tìm kiếm tin nhắn', { exact: true });
      await searchInputB.fill('kiến trúc hướng dịch vụ');
      await convPanelB.getByTestId('submit-message-search').click();
      await expect(convPanelB.getByTestId('message-search-item')).toHaveCount(1, { timeout: 10_000 });
      await expect(convPanelB.getByTestId('message-search-item')).toContainText('Báo cáo kiến trúc hướng dịch vụ tuần 15');

      await searchInputB.fill('kien truc');
      await convPanelB.getByTestId('submit-message-search').click();
      await expect(convPanelB.getByText('Không tìm thấy tin nhắn phù hợp.', { exact: true })).toBeVisible({ timeout: 10_000 });
      await convPanelB.getByRole('button', { name: 'Đóng tìm kiếm tin nhắn', exact: true }).click();
      await expect(convPanelB.getByRole('search', { name: 'Tìm kiếm tin nhắn' })).toBeHidden();

      // 4. File upload/download & voice-recorder audio upload/playback
      await convPanelA.getByTestId('file-upload-input').setInputFiles({
        name: 'tai-lieu-soa.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Tài liệu kiểm thử tuần 15', 'utf-8'),
      });
      await expect(convPanelA.getByTestId('file-attachment')).toContainText('tai-lieu-soa.txt', { timeout: 15_000 });
      await expect(convPanelA.getByTestId('pending-message')).toHaveCount(0, { timeout: 15_000 });

      await expect(convPanelB.getByTestId('file-attachment')).toContainText('tai-lieu-soa.txt', { timeout: 15_000 });
      const downloadPromise = pageB.waitForEvent('download');
      await convPanelB.getByTestId('file-download-button').click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('tai-lieu-soa.txt');

      await convPanelA.getByTestId('voice-record-button').click();
      await expect(convPanelA.getByTestId('voice-recording-bar')).toBeVisible({ timeout: 5_000 });
      await expect(convPanelA.getByTestId('voice-recording-bar')).toContainText('0:01', { timeout: 5_000 });
      await pageA.waitForTimeout(300);
      await convPanelA.getByTestId('send-recording-button').click();
      await expect(convPanelA.getByTestId('voice-recording-bar')).toBeHidden({ timeout: 5_000 });
      await expect(convPanelA.getByTestId('audio-attachment')).toBeVisible({ timeout: 15_000 });
      await expect(convPanelA.getByTestId('pending-message')).toHaveCount(0, { timeout: 15_000 });

      await expect(convPanelB.getByTestId('audio-attachment')).toBeVisible({ timeout: 15_000 });
      await expect(convPanelB.getByTestId('audio-attachment')).toContainText('Tin nhắn thoại');
      await expect(convPanelB.getByTestId('audio-attachment')).not.toContainText('.webm');
      await expect(convPanelB.getByTestId('audio-player')).toHaveAttribute('src', /^blob:/, { timeout: 15_000 });

      // 5. Text-to-Speech (TTS) & immediate stop on conversation switch
      await convPanelA.getByTestId('tts-toggle').click();
      await expect(convPanelA.getByTestId('tts-toggle')).toHaveAttribute('aria-pressed', 'true');
      expect(
        await pageA.evaluate(() => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState.spoken),
      ).toEqual([]);

      await draftA.fill('Tin của chính A không tự đọc');
      await draftA.press('Enter');
      await expect(convPanelA.getByTestId('pending-message')).toHaveCount(0, { timeout: 10_000 });
      await expect(convPanelA.getByTestId('message')).toHaveCount(5, { timeout: 10_000 });
      await expect(convPanelB.getByTestId('message')).toHaveCount(5, { timeout: 10_000 });
      expect(
        await pageA.evaluate(() => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState.spoken),
      ).toEqual([]);

      const cancelCountBeforeSwitch = await pageA.evaluate(
        () => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState.cancelCount,
      );

      const draftB = convPanelB.getByLabel('Tin nhắn', { exact: true });
      await draftB.fill('Thông báo mới đọc thành tiếng một lần');
      await draftB.press('Enter');
      await expect(convPanelA.getByTestId('message')).toHaveCount(6, { timeout: 10_000 });
      await expect(convPanelA.locator('[data-testid="message"]').last()).toContainText(
        'Thông báo mới đọc thành tiếng một lần',
      );

      await expect
        .poll(async () => {
          const st = await pageA.evaluate(
            () => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState,
          );
          return {
            triggered: st.spoken.length + st.audioPlayCount,
            active: st.speaking || st.audioPlaying,
            spokenTexts: st.spoken.map(item => item.text),
          };
        })
        .toMatchObject({ triggered: 1, active: true });

      const preSwitchState = await pageA.evaluate(
        () => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState,
      );
      if (preSwitchState.spoken.length > 0) {
        expect(preSwitchState.spoken).toEqual([
          { text: 'Thông báo mới đọc thành tiếng một lần', lang: 'vi-VN', voiceLang: 'vi-VN' },
        ]);
      }

      await directRoomItemA.click();
      await expect(convPanelA.locator('.chat-heading-title h2')).toHaveText(userB);

      const afterSwitchTts = await pageA.evaluate(
        () => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState,
      );
      expect(afterSwitchTts.speaking).toBe(false);
      expect(afterSwitchTts.audioPlaying).toBe(false);
      expect(afterSwitchTts.cancelCount).toBeGreaterThanOrEqual(1);
      expect(afterSwitchTts.cancelCount).toBeGreaterThan(cancelCountBeforeSwitch);

      const groupRoomItemA = pageA
        .locator('.conversation-list .conversation-item')
        .filter({ has: pageA.locator('strong').getByText('Nhóm Đồ Án Tuần 15', { exact: true }) });
      await groupRoomItemA.click();
      await expect(convPanelA.locator('.chat-heading-title h2')).toHaveText('Nhóm Đồ Án Tuần 15');
      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });
      await expect(convPanelA.getByTestId('tts-toggle')).toHaveAttribute('aria-pressed', 'true');
      await expect(convPanelA.getByTestId('message')).toHaveCount(6, { timeout: 10_000 });

      const afterReopenTts = await pageA.evaluate(
        () => (window as unknown as { __ttsTestState: TtsTestState }).__ttsTestState,
      );
      expect(afterReopenTts.spoken.length + afterReopenTts.audioPlayCount).toBe(1);

      // 6. AI Conversation Summary with real Ollama model (POST /api/v1/conversations/{id}/summary)
      await convPanelA.getByTestId('toggle-ai-summary').click();
      await expect(convPanelA.getByTestId('ai-summary-panel')).toBeVisible();
      await convPanelA.getByTestId('submit-ai-summary').click();
      await expect(convPanelA.getByTestId('ai-summary-result')).toBeVisible({ timeout: 240_000 });
      await expect(convPanelA.getByTestId('ai-summary-result')).toContainText('tin nhắn văn bản');
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
