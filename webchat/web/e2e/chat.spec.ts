import { expect, test, type Page } from '@playwright/test';

async function openChat(page: Page) {
  await page.goto('/#/login');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('long');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('example123');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  const conversation = page.getByRole('region', { name: 'Cuộc trò chuyện với lam', exact: true });
  if (!(await conversation.isVisible())) await page.getByRole('button', { name: /lam.*Cuộc trò chuyện riêng/ }).click();
  await expect(page.getByTestId('message')).toHaveCount(3);
  await expect(page.getByText('Đã kết nối', { exact: true })).toBeVisible();
}

test('local demo acknowledges text once, keeps it during navigation and resets on reload', async ({ page }, testInfo) => {
  await openChat(page);
  await expect(page.getByText(/Prism không hỗ trợ WebSocket/)).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  const text = '  Chào Lâm, mình đang thử chat!  ';
  await input.fill(text);
  await input.press('Enter');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect(page.getByTestId('pending-message')).toHaveCount(0);
  await expect(input).toHaveValue('');
  expect(await page.getByTestId('message').last().locator('p').first().textContent()).toBe(text);
  await input.fill('Dòng một');
  await input.press('Shift+Enter');
  await input.press('End');
  await input.press('x');
  await expect(input).toHaveValue('Dòng một\nx');
  await input.fill('Dòng một\nDòng hai');
  await page.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveCount(5);
  await page.screenshot({ path: testInfo.outputPath('chat-composer.png'), fullPage: true });

  const back = page.getByRole('button', { name: 'Quay lại danh sách trò chuyện', exact: true });
  if (await back.isVisible()) await back.click();
  await page.getByRole('button', { name: 'Bạn bè', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Bạn bè.', exact: true })).toBeVisible();
  if (await back.isVisible()) await back.click();
  await page.getByRole('button', { name: 'Tin nhắn', exact: true }).click();
  if (!(await page.getByRole('textbox', { name: 'Tin nhắn', exact: true }).isVisible())) await page.getByRole('button', { name: /lam.*Cuộc trò chuyện riêng/ }).click();
  await expect(page.getByTestId('message')).toHaveCount(5);
  await page.reload();
  const region = page.getByRole('region', { name: 'Cuộc trò chuyện với lam', exact: true });
  if (!(await region.isVisible())) await page.getByRole('button', { name: /lam.*Cuộc trò chuyện riêng/ }).click();
  await expect(page.getByTestId('message')).toHaveCount(3);
});

test('summary does not mark read, while explicit read update uses the loaded snapshot', async ({ page }, testInfo) => {
  const updates: number[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname.endsWith('/read-state')) updates.push(request.postDataJSON().through_seq);
  });
  await openChat(page);
  await expect(page.getByText(/Đã đọc đến tin 10/)).toBeVisible();
  const summaryResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/unread-summary'));
  await page.getByRole('button', { name: 'Tóm tắt tin chưa đọc', exact: true }).click();
  const response = await summaryResponse;
  expect(response.request().postData()).toBeNull();
  const summary = page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true });
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('lam');
  const heading = await page.getByRole('heading', { name: 'lam', exact: true }).boundingBox();
  expect(heading?.y).toBeGreaterThanOrEqual(0);
  expect(updates).toEqual([]);
  await expect(page.getByText(/Đã đọc đến tin 10/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('unread-summary.png'), fullPage: true });
  await page.getByRole('button', { name: 'Đánh dấu đã đọc', exact: true }).click();
  await expect(page.getByText(/Đã đọc đến tin 12/)).toBeVisible();
  expect(updates).toEqual([12]);
  await expect(summary).toHaveCount(0);
});

test('summary/read errors preserve the marker and composer validates Unicode length', async ({ page }) => {
  await page.route('**/unread-summary', route => route.fulfill({ status: 503, json: { request_id: '55000000-0000-4000-8000-000000000017', error: { code: 'SUMMARY_UNAVAILABLE', message: 'Unavailable' } } }));
  await openChat(page);
  await page.getByRole('button', { name: 'Tóm tắt tin chưa đọc', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('tóm tắt');
  await expect(page.getByText(/Đã đọc đến tin 10/)).toBeVisible();
  await page.unroute('**/unread-summary');
  await page.getByRole('button', { name: 'Thử tóm tắt lại', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Tóm tắt tin chưa đọc', exact: true })).toBeVisible();
  await page.route('**/read-state', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 422, json: { request_id: '55000000-0000-4000-8000-000000000015', error: { code: 'READ_AHEAD', message: 'Ahead' } } })
    : route.continue());
  await page.getByRole('button', { name: 'Đánh dấu đã đọc', exact: true }).click();
  await expect(page.getByText(/Đã đọc đến tin 10/)).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('đọc');
  await page.unroute('**/read-state');
  await page.getByRole('button', { name: 'Đánh dấu đã đọc', exact: true }).click();
  await expect(page.getByText(/Đã đọc đến tin 12/)).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await input.fill('😀'.repeat(4001));
  await expect(page.getByRole('button', { name: 'Gửi tin nhắn', exact: true })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('4.000');
  await expect(page.getByTestId('message')).toHaveCount(3);
});
