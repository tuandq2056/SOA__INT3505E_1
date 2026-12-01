import { defineConfig, devices } from '@playwright/test';

// Keep browser tests isolated from developers' Prism/Vite sessions on 4010/5173.
const apiPort = Number(process.env.WEBCHAT_E2E_API_PORT ?? 4011);
const webPort = Number(process.env.WEBCHAT_E2E_WEB_PORT ?? 5174);
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const webOrigin = `http://127.0.0.1:${webPort}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: webOrigin,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop-chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
    {
      name: 'mobile-chrome',
      use: {
        browserName: 'chromium',
        channel: 'chrome',
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: [
    {
      command: `node node_modules/@stoplight/prism-cli/dist/index.js mock ../contracts/openapi.yaml -h 127.0.0.1 -p ${apiPort}`,
      url: `${apiOrigin}/api/v1/users/me`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${webPort} --strictPort --bypass-lock`,
      url: webOrigin,
      env: { VITE_API_BASE_URL: apiOrigin, VITE_API_MODE: 'mock' },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
