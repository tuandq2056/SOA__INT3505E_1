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
      await expect(convPanelA.getByTestId('message-receipt')).toContainText('Đã nhận');
      await expect(convPanelB.getByTestId('message-receipt')).toContainText('Đã nhận');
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
});
