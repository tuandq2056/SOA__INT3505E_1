import { expect, test, type Page } from '@playwright/test';

const sessionKey = 'webchat.session.v1';
const longId = 'a1000000-0000-4000-8000-000000000001';

function accountButton(page: Page) {
  return page.getByRole('button', { name: /Tài khoản của bạn/ }).filter({ visible: true }).first();
}

async function fillLogin(page: Page, username = 'long', password = 'example123') {
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill(username);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
}

async function login(page: Page, screenshotPath?: string) {
  await page.goto('/#/login');
  if (screenshotPath) await page.screenshot({ path: screenshotPath, fullPage: true });
  await fillLogin(page);
  const meResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/users/me' && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  const response = await meResponse;
  expect(response.request().headers().authorization).toMatch(/^Bearer .+/);
  expect(await response.json()).toEqual({ id: longId, username: 'long' });
  await expect(accountButton(page)).toBeVisible();
}

async function openConversation(page: Page) {
  if (!(await page.getByTestId('message').first().isVisible())) {
    await page.getByRole('button', { name: /lam/i }).first().click();
  }
  await expect(page.getByTestId('message')).toHaveCount(3);
}

test('Prism login uses /users/me identity, persists on reload and clears on logout', async ({ page }, testInfo) => {
  await login(page, testInfo.outputPath('auth-login.png'));
  await openConversation(page);
  await page.screenshot({ path: testInfo.outputPath('authenticated-chat.png'), fullPage: true });
  const messages = page.getByTestId('message');
  await expect(page.locator('[data-testid="message"][data-own="true"]')).toHaveCount(2);
  await expect(page.locator('[data-testid="message"][data-own="false"]')).toHaveCount(1);
  await expect(messages.nth(0)).toContainText('Lâm ơi, mình cùng chuẩn bị demo WebChat nhé?');
  await expect(messages.nth(1)).toContainText('Được nhé!');
  await expect(messages.nth(2)).toContainText('Tuyệt, mình sẽ chạy Prism.');

  const stored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? 'null'), sessionKey);
  expect(stored.accessToken).toBeTruthy();
  expect(stored.expiresAt).toBeGreaterThan(Date.now());
  expect(await page.evaluate(() => localStorage.length)).toBe(0);

  await page.reload();
  await expect(accountButton(page)).toBeVisible();
  await openConversation(page);
  await expect(page.locator('[data-testid="message"][data-own="true"]')).toHaveCount(2);
  if (!(await accountButton(page).isVisible())) {
    await page.getByRole('button', { name: 'Quay lại danh sách trò chuyện', exact: true }).click();
  }
  await accountButton(page).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Đăng xuất', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Đăng nhập', exact: true })).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), sessionKey)).toBeNull();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Đăng nhập', exact: true })).toBeVisible();
});

test('registration validates Unicode code points and preserves password whitespace through Prism', async ({ page }) => {
  await page.goto('/#/register');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('new_friend');
  // Seven astral characters are seven Unicode code points, although JS length is fourteen.
  await page.getByLabel('Mật khẩu', { exact: true }).fill('😀'.repeat(7));
  await page.getByLabel('Nhập lại mật khẩu', { exact: true }).fill('😀'.repeat(7));
  await page.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
  await expect(page.getByText('Mật khẩu cần có 8–128 ký tự.', { exact: true })).toBeVisible();

  const password = ` ${'😀'.repeat(6)} `;
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByLabel('Nhập lại mật khẩu', { exact: true }).fill('does-not-match');
  await page.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
  await expect(page.getByText('Mật khẩu nhập lại chưa khớp.', { exact: true })).toBeVisible();
  await page.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);

  const registration = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/auth/register' && response.status() === 201,
  );
  await page.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
  const response = await registration;
  expect(response.request().postDataJSON()).toEqual({ username: 'new_friend', password });
  // Prism is stateless: its named example returns Long for every valid registration/login.
  await expect(accountButton(page)).toBeVisible();
  await openConversation(page);
  await expect(page.locator('[data-testid="message"][data-own="true"]')).toHaveCount(2);
});

test('short-password login reaches the API; credential and network errors allow retry', async ({ page }) => {
  await page.goto('/#/login');
  await page.route('**/api/v1/auth/login', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    expect(route.request().postDataJSON()).toEqual({ username: '?', password: 'x' });
    await route.fulfill({
      status: 401,
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: { request_id: '55000000-0000-4000-8000-000000000001', error: { code: 'INVALID_CREDENTIALS', message: 'Wrong credentials' } },
    });
  });
  await fillLogin(page, '?', 'x');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Tên đăng nhập hoặc mật khẩu chưa đúng.');
  expect(await page.evaluate(key => sessionStorage.getItem(key), sessionKey)).toBeNull();

  await page.unroute('**/api/v1/auth/login');
  await page.route('**/api/v1/auth/login', route => route.abort('failed'));
  await fillLogin(page);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Không kết nối được máy chủ.');
  await expect(page.getByRole('button', { name: 'Đăng nhập', exact: true })).toBeEnabled();

  await page.unroute('**/api/v1/auth/login');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(accountButton(page)).toBeVisible();
});

test('a protected 401 with an empty body clears the restored session', async ({ page }) => {
  await login(page);
  await page.route('**/api/v1/users/me', route => route.fulfill({
    status: 401,
    headers: { 'Access-Control-Allow-Origin': '*' },
    body: '',
  }));
  await page.reload();
  await expect(page.getByRole('button', { name: 'Đăng nhập', exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Phiên đăng nhập đã hết hạn.');
  expect(await page.evaluate(key => sessionStorage.getItem(key), sessionKey)).toBeNull();
});
