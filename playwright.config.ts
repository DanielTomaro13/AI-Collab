import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { NO_ENV_FILE } from './tests/no-env-file.js';

const E2E_PORT = Number(process.env.AI_COLLAB_E2E_PORT ?? '18787');
const E2E_BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
const E2E_DATA_DIR = path.join(os.tmpdir(), `ai-collab-e2e-data-${E2E_PORT}`);
const E2E_SANDBOX_DIR = path.join(os.tmpdir(), `ai-collab-e2e-sandbox-${E2E_PORT}`);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: E2E_BASE_URL,
    serviceWorkers: 'block',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
  },
  webServer: {
    command: 'npx tsx --disable-warning=ExperimentalWarning src/server/index.ts',
    url: `${E2E_BASE_URL}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      ...NO_ENV_FILE,
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E_PORT),
      AI_COLLAB_DATA_DIR: E2E_DATA_DIR,
      AI_COLLAB_SANDBOX_DIR: E2E_SANDBOX_DIR,
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      CAFFEINATE_MODE: 'off',
      LOG_LEVEL: 'warn',
    },
  },
  projects: [
    {
      name: 'iPhone 15',
      use: {
        browserName: 'chromium',
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      },
    },
    // The engine of Safari. It needs `npx playwright install webkit`, so it is opt-in.
    ...(process.env.PLAYWRIGHT_WEBKIT
      ? [
          {
            name: 'iPhone 15 (WebKit)',
            use: {
              browserName: 'webkit' as const,
              viewport: { width: 390, height: 664 },
              deviceScaleFactor: 3,
              isMobile: true,
              hasTouch: true,
            },
          },
        ]
      : []),
    {
      name: 'Pixel 7',
      use: {
        browserName: 'chromium',
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 2.625,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
