import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// Keep browser tests isolated from developers' Vite sessions on 5173.
const apiPort = Number(process.env.WEBCHAT_E2E_API_PORT ?? 4011);
const webPort = Number(process.env.WEBCHAT_E2E_WEB_PORT ?? 5174);
const liveWebPort = Number(process.env.WEBCHAT_E2E_LIVE_WEB_PORT ?? 5175);
const fullLiveWebPort = Number(process.env.WEBCHAT_E2E_FULL_LIVE_WEB_PORT ?? 5176);
const liveGatewayUrl = (process.env.WEBCHAT_LIVE_GATEWAY_URL ?? '').trim().replace(/\/+$/, '');
const liveContainerWebUrl = (process.env.WEBCHAT_LIVE_WEB_URL ?? '').trim().replace(/\/+$/, '');
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const webOrigin = `http://127.0.0.1:${webPort}`;

function browserLaunchOptions() {
  const customPath = process.env.WEBCHAT_E2E_BROWSER_PATH;
  if (customPath && existsSync(customPath)) return { launchOptions: { executablePath: customPath } };
  if (existsSync('/opt/google/chrome/chrome') || existsSync('/usr/bin/google-chrome')) {
    return { channel: 'chrome' as const };
  }
  if (existsSync('/opt/microsoft/msedge/msedge')) {
    return { launchOptions: { executablePath: '/opt/microsoft/msedge/msedge' } };
  }
  return {};
}

const browserOpts = browserLaunchOptions();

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
    {
      name: 'desktop-chrome',
      testIgnore: ['**/chat.live.spec.ts', '**/full-live.spec.ts'],
      use: { ...devices['Desktop Chrome'], ...browserOpts },
    },
    {
      name: 'mobile-chrome',
      testIgnore: ['**/chat.live.spec.ts', '**/full-live.spec.ts'],
      use: {
        browserName: 'chromium',
        ...browserOpts,
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: 'live-chat-chrome',
      testMatch: '**/chat.live.spec.ts',
      use: { ...devices['Desktop Chrome'], ...browserOpts, baseURL: `http://127.0.0.1:${liveWebPort}` },
    },
    {
      name: 'full-live-e2e',
      testMatch: '**/full-live.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        ...browserOpts,
        baseURL: liveContainerWebUrl || `http://127.0.0.1:${fullLiveWebPort}`,
      },
    },
  ],
  webServer: liveContainerWebUrl
    ? undefined
    : liveGatewayUrl
      ? [
          {
            command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${fullLiveWebPort} --strictPort --bypass-lock`,
            url: `http://127.0.0.1:${fullLiveWebPort}`,
            env: { VITE_API_BASE_URL: liveGatewayUrl, VITE_API_MODE: 'live', VITE_WS_URL: '' },
            reuseExistingServer: false,
            timeout: 60_000,
          },
        ]
      : [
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
        {
          command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${liveWebPort} --strictPort --bypass-lock`,
          url: `http://127.0.0.1:${liveWebPort}`,
          env: { VITE_API_BASE_URL: apiOrigin, VITE_API_MODE: 'live', VITE_WS_URL: '' },
          reuseExistingServer: false,
          timeout: 60_000,
        },
      ],
});
