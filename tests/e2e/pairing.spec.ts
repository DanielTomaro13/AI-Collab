import { expect, test, type Page } from '@playwright/test';
import { expectSavedOnDevice } from './saved.js';
import { startProxy, startSecuredServer, type SecuredServer } from './servers.js';

let server: SecuredServer;
test.beforeAll(async () => {
  server = await startSecuredServer();
});
test.afterAll(async () => {
  await server.stop();
});

const signIn = (page: Page) => page.getByRole('heading', { name: 'Connect this device' });
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

async function offer(): Promise<{ link: string; pin: string }> {
  const text = await server.auth('pair');
  return {
    link: text.match(/Pairing URL : (\S+)/)![1]!,
    pin: text.match(/6-Digit PIN : ([\d ]+)/)![1]!.trim(),
  };
}

test('the PIN from the Mac signs a phone in, a wrong one does not', async ({ page }) => {
  const { pin } = await offer();
  await page.goto(server.url);
  await expect(signIn(page)).toBeVisible();
  const wrong = pin.startsWith('9') ? '000 000' : `9${pin.slice(1)}`;
  await page.getByLabel('6-digit PIN').fill(wrong);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('alert')).toContainText('That did not work');
  await expect(signIn(page)).toBeVisible();

  await page.getByLabel('6-digit PIN').fill(pin);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(composer(page)).toBeVisible();
  await page.reload();
  await expect(composer(page)).toBeVisible();
});

test('the QR code works once, and revoking signs out a phone that is in use', async ({
  page,
  browser,
}) => {
  const { link } = await offer();
  await page.goto(link);
  await expect(composer(page)).toBeVisible();
  expect(page.url()).not.toContain('token');

  const other = await browser.newContext();
  const second = await other.newPage();
  await second.goto(link);
  await expect(signIn(second)).toBeVisible();
  await expect(second.getByRole('alert')).toBeVisible();
  await other.close();

  await composer(page).fill('What stays on this phone');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await composer(page).fill('Not sent yet');
  await server.auth('revoke-all');
  await expect(signIn(page)).toBeVisible();
  await expect(page.getByText('This device was removed')).toBeVisible();
  await expect(page.getByText('What stays on this phone')).toHaveCount(0);

  const { pin } = await offer();
  await page.getByLabel('6-digit PIN').fill(pin);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(composer(page)).toHaveValue('');
});

test('a device whose Tailscale account is not let in hears that, and not that its address is wrong', async ({ page }) => {
  const problem = page.getByRole('alert');
  // The server of this test lets no account in yet.
  await page.setExtraHTTPHeaders({ 'Tailscale-User-Login': 'owner@example.invalid' });
  await page.goto(server.url);
  await expect(problem).toContainText('No account is allowed yet');
  await expect(problem).toContainText('TAILSCALE_ALLOWED_LOGINS');
  await expect(page.getByText('Wrong address')).toHaveCount(0);

  const answer = (reason?: string) =>
    page.route('**/api/auth/status', (route) =>
      route.fulfill({
        status: 403,
        json: { error: { code: 'TAILSCALE_USER_DENIED', message: 'Not authorized.', retryable: false, reason } },
      }),
    );
  for (const [reason, title] of [
    ['account_not_allowed', 'This account is not allowed yet'],
    ['account_changed', 'This device has changed its account'],
    [undefined, 'Wrong address'],
    ['one_from_a_newer_server', 'Wrong address'],
  ] as const) {
    await answer(reason);
    await page.getByRole('button', { name: 'Retry connection' }).click();
    await expect(problem).toContainText(title);
  }

  await page.unroute('**/api/auth/status');
  await page.setExtraHTTPHeaders({});
  await page.getByRole('button', { name: 'Retry connection' }).click();
  await expect(signIn(page)).toBeVisible();
});

test('a code that was scanned with the wrong account leaves nothing behind once that is put right', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'Tailscale-User-Login': 'owner@example.invalid' });
  await page.goto((await offer()).link);
  await expect(page.getByRole('alert')).toContainText('No account is allowed yet');

  await page.setExtraHTTPHeaders({});
  await page.getByRole('button', { name: 'Retry connection' }).click();
  await expect(signIn(page)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('an open app says so when the account of the device is not let in any more', async ({ page }) => {
  await page.goto((await offer()).link);
  await expect(composer(page)).toBeVisible();
  await page.setExtraHTTPHeaders({ 'Tailscale-User-Login': 'owner@example.invalid' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('alert')).toContainText('No account is allowed yet');
});

test('settings show a QR code only for an address that a phone can open', async ({ page }) => {
  const settings = page.locator('dialog[aria-labelledby="settings-sheet-title"]');
  await page.goto((await offer()).link);
  await expect(composer(page)).toBeVisible();
  await page.getByRole('button', { name: 'Settings' }).click();
  await settings.getByRole('tab', { name: 'Phone & Devices' }).click();
  await settings.getByRole('button', { name: 'Make a code' }).click();
  await expect(settings.getByText('Your phone cannot connect yet')).toBeVisible();
  await expect(settings.getByRole('img', { name: /QR code/ })).toHaveCount(0);

  await page.route('**/api/auth/pair/create', (route) =>
    route.fulfill({
      status: 201,
      json: { qrUrl: 'https://example.ts.net/#token=abc', pin: '123456', expiresAt: Date.now() + 300_000 },
    }),
  );
  await settings.getByRole('button', { name: 'Make a code' }).click();
  await expect(settings.getByRole('img', { name: /QR code/ })).toBeVisible();
});

test.describe('Signing out without the Mac', () => {
  const settings = (page: Page) => page.locator('dialog[aria-labelledby="settings-sheet-title"]');

  async function connect(page: Page): Promise<void> {
    await expect(signIn(page)).toBeVisible();
    await page.getByLabel('6-digit PIN').fill((await offer()).pin);
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(composer(page)).toBeVisible();
  }

  async function signOut(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Settings' }).click();
    await settings(page).getByRole('button', { name: 'Sign out', exact: true }).click();
    await settings(page).getByRole('button', { name: /^Tap again/ }).click();
  }

  test('says so, and the device is signed out before anything is shown again', async ({ page }) => {
    const proxy = await startProxy(server.url);
    try {
      await page.goto(proxy.url);
      await connect(page);
      await composer(page).fill('Only for me');
      await page.getByRole('button', { name: 'Send prompt' }).click();
      await expect(page.locator('.message-card-footer')).toBeVisible();
      await expectSavedOnDevice(page);

      proxy.instead = (path) => (path.startsWith('/api/') ? 'drop' : null);
      await signOut(page);
      await expect(page.getByRole('heading', { name: 'Your Mac cannot be reached' })).toBeVisible();
      await expect(page.getByText('for your Mac this device is still connected')).toBeVisible();
      await page.reload();
      await expect(page.getByText('for your Mac this device is still connected')).toBeVisible();
      await expect(page.getByText('Only for me')).toHaveCount(0);

      proxy.instead = () => null;
      const asked: string[] = [];
      page.on('request', (r) => r.url().includes('/api/') && asked.push(new URL(r.url()).pathname));
      await page.reload();
      await expect(signIn(page)).toBeVisible();
      expect(asked).toEqual(['/api/auth/logout', '/api/auth/status']);
      expect((await page.request.get(`${proxy.url}/api/threads`)).status()).toBe(401);

      // Connected once more, the device stays connected.
      await connect(page);
      await page.reload();
      await expect(composer(page)).toBeVisible();
    } finally {
      await proxy.stop();
    }
  });

  test('counts when the app is closed before the Mac answered, also for a new code', async ({ page }) => {
    const proxy = await startProxy(server.url);
    try {
      await page.goto(proxy.url);
      await connect(page);
      const sessions = async () =>
        ((await (await page.request.get(`${proxy.url}/api/auth/sessions`)).json()) as { sessions: unknown[] })
          .sessions.length;
      const before = await sessions();
      await composer(page).fill('Not sent yet');

      proxy.instead = (path) => (path.startsWith('/api/') ? 'hang' : null);
      await signOut(page);
      await expect(composer(page)).toBeHidden();
      await page.goto('about:blank');
      proxy.instead = () => null;
      const { link } = await offer();
      await page.goto(link.replace(server.url, proxy.url));
      await expect(composer(page)).toBeVisible();
      await page.reload();
      // Whoever connects the device next does not find what was typed on it.
      await expect(composer(page)).toHaveValue('');
      // The new one is there in place of the old one.
      expect(await sessions()).toBe(before);
    } finally {
      await proxy.stop();
    }
  });
});

test.describe('Notifications', () => {
  test.use({ serviceWorkers: 'allow' });

  /** There is no push service here, so the browser only pretends. It forgets the address as soon as it
   *  is told to delete what the app stored, like a real one. The permission is pretended as well: some
   *  browsers without a window refuse notifications whatever the test allows. */
  const pretendPush = () => {
    const subscription = () => {
      const endpoint = localStorage.getItem('test-push');
      if (!endpoint) return null;
      return { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: 'key', auth: 'secret' } }) };
    };
    const pushManager = {
      getSubscription: async () => subscription(),
      subscribe: async () => {
        localStorage.setItem('test-push', `https://push.example/${Date.now()}`);
        return subscription();
      },
    };
    Object.assign(window, {
      PushManager: class {},
      Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    });
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { get: () => pushManager });
  };

  test('reach a phone again after it was removed and paired once more', async ({ page }) => {
    const told: string[] = [];
    page.on('response', (res) => {
      if (!res.url().endsWith('/api/push/subscribe')) return;
      told.push(`${res.status()} ${res.request().postDataJSON().subscription.endpoint}`);
    });
    await page.addInitScript(pretendPush);
    await page.goto((await offer()).link);
    const hint = page.getByText('Notifications are off on this device.');
    await expect(hint).toBeVisible();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await expect(page.getByText('Notifications are on')).toBeVisible();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^201 https:\/\/push\.example\//);

    // The Mac hears the same address again whenever the app starts.
    await page.reload();
    await expect.poll(() => told).toEqual([told[0], told[0]]);
    await expect(composer(page)).toBeVisible();
    await expect(hint).toHaveCount(0);

    await server.auth('revoke-all');
    await page.getByRole('button', { name: 'Open conversations' }).click();
    await expect(signIn(page)).toBeVisible();
    // The browser has deleted the worker by now, or puts it back if it was just looking for a new version.
    await page.getByLabel('6-digit PIN').fill((await offer()).pin);
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(hint).toBeVisible();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await expect.poll(() => told.length).toBe(3);
    expect(told[2]).toMatch(/^201 /);
    expect(told[2]).not.toBe(told[0]);
  });
});
