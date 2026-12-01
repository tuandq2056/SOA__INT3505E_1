import { expect, test, type Locator, type Page } from '@playwright/test';

const id = (suffix: string) => `a1000000-0000-4000-8000-00000000000${suffix}`;
const requestId = (suffix: string) => `f1000000-0000-4000-8000-00000000000${suffix}`;
const nghia = { id: id('3'), username: 'nghia' };

async function login(page: Page) {
  await page.goto('/#/login');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('long');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('example123');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible();
}

async function openFriends(page: Page) {
  await page.getByRole('button', { name: 'Bạn bè', exact: true }).click();
  const panel = page.locator('.friends-panel');
  await expect(panel.getByTestId('friend-row')).toContainText('nghia');
  await expect(panel.getByRole('button', { name: 'Nhắn tin với nghia', exact: true })).toBeEnabled();
  return panel;
}

async function findUser(panel: Locator, username: string) {
  await panel.getByRole('tab', { name: 'Tìm bạn', exact: true }).click();
  await panel.getByLabel('Username của bạn bè', { exact: true }).fill(username);
  await panel.getByRole('button', { name: 'Tìm kiếm', exact: true }).click();
}

test('Prism friends, exact lookup, self prevention and outgoing invitations', async ({ page }, testInfo) => {
  await login(page);
  const panel = await openFriends(page);
  await page.screenshot({ path: testInfo.outputPath('friends-list.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const filter = panel.getByLabel('Tìm trong danh sách bạn bè đã tải', { exact: true });
  await filter.fill('missing');
  await expect(panel.getByTestId('friend-row')).toHaveCount(0);
  await expect(panel.getByRole('heading', { name: 'Chưa tìm thấy bạn bè', exact: true })).toBeVisible();
  await filter.fill('NGH');
  await expect(panel.getByTestId('friend-row')).toHaveCount(1);

  await findUser(panel, 'nobody_here');
  await expect(panel.getByRole('alert')).toContainText('Không tìm thấy người dùng');
  await findUser(panel, 'LONG');
  await expect(panel.getByText('Đây là tài khoản của bạn', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Kết bạn', exact: true })).toHaveCount(0);
  await findUser(panel, 'LaM');
  await expect(panel.locator('.friend-search-result')).toContainText('@lam');
  const invitation = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/friend-requests');
  await panel.getByRole('button', { name: 'Kết bạn', exact: true }).click();
  const response = await invitation;
  expect([200, 201]).toContain(response.status());
  expect(response.request().postDataJSON()).toEqual({ recipient_id: id('2') });
  expect(response.request().headers().authorization).toMatch(/^Bearer .+/);
  await expect(panel.getByRole('status')).toContainText('Đã gửi lời mời kết bạn đến @lam');
  await expect(panel.getByText('Đã gửi lời mời', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('friends-lookup.png'), fullPage: true });

  await panel.getByRole('tab', { name: 'Lời mời đã gửi', exact: true }).click();
  await expect(panel.getByTestId('request-row')).toHaveCount(2);
  const cancellation = page.waitForRequest(request => request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith(requestId('4')));
  await panel.getByRole('button', { name: 'Hủy lời mời gửi đến minh', exact: true }).click();
  expect((await cancellation).postDataJSON()).toEqual({ status: 'cancelled' });
  await expect(panel.getByRole('status')).toContainText('Đã hủy lời mời gửi đến @minh');
  await expect(panel.getByTestId('request-row')).toHaveCount(1);
  await panel.getByRole('button', { name: 'Hủy lời mời gửi đến lam', exact: true }).click();
  await expect(panel.getByTestId('request-row')).toHaveCount(0);
});

test('incoming decisions follow actor roles and deleting friendship handles real 204', async ({ page }) => {
  await login(page);
  let panel = await openFriends(page);
  await panel.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
  await expect(panel.getByTestId('request-row')).toContainText('tuan');
  await expect(panel.getByRole('button', { name: /Hủy lời mời/ })).toHaveCount(0);
  const acceptance = page.waitForRequest(request => request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith(requestId('3')));
  await panel.getByRole('button', { name: 'Chấp nhận lời mời từ tuan', exact: true }).click();
  expect((await acceptance).postDataJSON()).toEqual({ status: 'accepted' });
  await expect(panel.getByRole('status')).toContainText('Bạn và @tuan đã trở thành bạn bè');
  await expect(panel.getByTestId('request-row')).toHaveCount(0);
  await panel.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
  await expect(panel.getByTestId('friend-row')).toHaveCount(2);

  // Prism is stateless; reload deliberately restores the initial pending invitation.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Bạn bè', exact: true })).toBeVisible();
  panel = await openFriends(page);
  await panel.getByRole('tab', { name: 'Lời mời đã nhận', exact: true }).click();
  const decline = page.waitForRequest(request => request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith(requestId('3')));
  await panel.getByRole('button', { name: 'Từ chối lời mời từ tuan', exact: true }).click();
  expect((await decline).postDataJSON()).toEqual({ status: 'declined' });
  await expect(panel.getByRole('status')).toContainText('Đã từ chối lời mời từ @tuan');
  await expect(panel.getByTestId('request-row')).toHaveCount(0);
  await panel.getByRole('tab', { name: 'Bạn bè', exact: true }).click();
  await panel.getByRole('button', { name: 'Bỏ kết bạn với nghia', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Bỏ kết bạn với @nghia?', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Giữ lại', exact: true }).click();
  await expect(panel.getByTestId('friend-row')).toHaveCount(1);
  await panel.getByRole('button', { name: 'Bỏ kết bạn với nghia', exact: true }).click();
  const removal = page.waitForResponse(response => response.request().method() === 'DELETE' && new URL(response.url()).pathname === `/api/v1/friends/${nghia.id}`);
  await dialog.getByRole('button', { name: 'Bỏ kết bạn', exact: true }).click();
  expect((await removal).status()).toBe(204);
  await expect(dialog).toBeHidden();
  await expect(panel.getByTestId('friend-row')).toHaveCount(0);
  await expect(panel.getByRole('status')).toContainText('Đã bỏ kết bạn với @nghia');
  await expect(panel.getByRole('alert')).toHaveCount(0);
});

test('opening a friend chat uses the returned peer and its own history', async ({ page }) => {
  await login(page);
  const panel = await openFriends(page);
  const conversation = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === `/api/v1/conversations/direct/${nghia.id}`);
  await panel.getByRole('button', { name: 'Nhắn tin với nghia', exact: true }).click();
  const response = await conversation;
  expect(response.status()).toBe(200);
  expect((await response.json()).peer).toEqual(nghia);
  await expect(page.getByRole('heading', { name: 'nghia', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Chưa có tin nhắn nào', exact: true })).toBeVisible();
  await expect(page.getByTestId('message')).toHaveCount(0);
});

test('reverse invitation uses related_id and a failed decision remains retryable', async ({ page }) => {
  await page.route('**/api/v1/friend-requests?*', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('direction') === 'incoming') return route.fulfill({ json: { items: [], next_cursor: null } });
    return route.continue();
  });
  await page.route('**/api/v1/friend-requests', route => {
    if (route.request().method() !== 'POST') return route.continue();
    expect(route.request().postDataJSON()).toEqual({ recipient_id: id('4') });
    return route.fulfill({ status: 409, json: { request_id: 'test-error', error: { code: 'INCOMING_REQUEST_EXISTS', message: 'Reverse invitation', related_id: requestId('3') } } });
  });
  await login(page);
  const panel = await openFriends(page);
  await findUser(panel, 'tuan');
  await panel.getByRole('button', { name: 'Kết bạn', exact: true }).click();
  await expect(panel.getByText('Lời mời từ @tuan', { exact: true })).toBeVisible();
  const decisionPath = `**/api/v1/friend-requests/${requestId('3')}`;
  await page.route(decisionPath, route => route.fulfill({ status: 409, json: { request_id: 'test-error', error: { code: 'REQUEST_CLOSED', message: 'Already closed' } } }));
  await panel.getByRole('button', { name: 'Chấp nhận lời mời', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('Lời mời đã được xử lý');
  await page.unroute(decisionPath);
  const accepted = page.waitForRequest(request => request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith(requestId('3')));
  await panel.getByRole('button', { name: 'Chấp nhận lời mời', exact: true }).click();
  expect((await accepted).postDataJSON()).toEqual({ status: 'accepted' });
  await expect(panel.getByRole('status')).toContainText('Bạn và @tuan đã trở thành bạn bè');
});

test('friend filtering includes loaded cursor pages without duplicating rows', async ({ page }) => {
  await page.route('**/api/v1/friends?*', route => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    expect(url.searchParams.get('limit')).toBe('30');
    if (cursor) {
      expect(cursor).toBe('opaque+/=');
      return route.fulfill({ json: { items: [nghia, { id: id('6'), username: 'lan' }], next_cursor: null } });
    }
    return route.fulfill({ json: { items: [nghia], next_cursor: 'opaque+/=' } });
  });
  await login(page);
  const panel = await openFriends(page);
  const filter = panel.getByLabel('Tìm trong danh sách bạn bè đã tải', { exact: true });
  await filter.fill('lan');
  await expect(panel.getByTestId('friend-row')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Xem thêm', exact: true }).click();
  await expect(panel.getByTestId('friend-row')).toContainText('lan');
  await filter.clear();
  await expect(panel.getByTestId('friend-row')).toHaveCount(2);
  await expect(panel.getByRole('button', { name: 'Xem thêm', exact: true })).toHaveCount(0);
});
