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

      // 4. User B accepts friend invitation & verifies friendship
      await pageB.getByRole('button', { name: 'Bạn bè', exact: true }).click();
      const panelB = pageB.locator('.friends-panel');
      await panelB.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
      await expect(panelB.getByTestId('request-row')).toContainText(userA);
      await panelB.getByRole('button', { name: `Chấp nhận lời mời từ ${userA}`, exact: true }).click();
      await expect(panelB.getByRole('status')).toContainText(`Bạn và @${userA} đã trở thành bạn bè`);
      await panelB.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
      await expect(panelB.getByTestId('friend-row')).toContainText(userA);

      // 5. User A refreshes Friends list & opens direct chat room with User B
      await panelA.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
      await pageA.getByRole('button', { name: 'Tải lại danh sách bạn bè hoặc lời mời', exact: true }).click();
      await expect(panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true })).toBeVisible({ timeout: 10_000 });
      await panelA.getByRole('button', { name: `Nhắn tin với ${userB}`, exact: true }).click();

      const convPanelA = pageA.getByTestId('conversation-panel');
      await expect(convPanelA).toBeVisible();
      await expect(convPanelA.locator('.chat-connection-label')).toHaveText('Đã kết nối', { timeout: 10_000 });

      // User B reloads page to verify GET /api/v1/conversations returns the direct room, then opens it
      await pageB.reload();
      await expect(pageB.locator('.conversation-list')).toContainText(userA, { timeout: 10_000 });
      await pageB.locator('.conversation-item', { hasText: userA }).click();
      const convPanelB = pageB.getByTestId('conversation-panel');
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

      // 7. User B reloads page -> views latest 30, scrolls older messages (before_seq), marks read
      await pageB.reload();
      await expect(pageB.locator('.conversation-item', { hasText: userA })).toBeVisible({ timeout: 10_000 });
      await pageB.locator('.conversation-item', { hasText: userA }).click();
      await expect(convPanelB.locator('[data-testid="message"]').last()).toContainText('Tin 31 từ A', { timeout: 10_000 });

      const loadOlderBtn = convPanelB.getByRole('button', { name: 'Xem tin nhắn trước đó', exact: true });
      await expect(loadOlderBtn).toBeVisible();
      await loadOlderBtn.click();
      await expect(convPanelB.locator('.message-list[aria-label="Lịch sử tin nhắn"]')).toContainText('Tin 1: Xin chào realtime từ A', { timeout: 10_000 });

      const markReadBtn = convPanelB.getByRole('button', { name: 'Đánh dấu đã đọc', exact: true });
      await expect(markReadBtn).toBeEnabled();
      await markReadBtn.click();
      await expect(convPanelB.locator('.chat-read-info')).toContainText('Bạn đã đọc hết tin văn bản mới', { timeout: 10_000 });
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
