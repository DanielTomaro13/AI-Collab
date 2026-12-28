import { expect, test } from '@playwright/test';

/** What a change of the build tool or of the styles could break without any other test noticing. */
test.describe('The built app', () => {
  test('keeps to its own content rules and loads files that may be cached for good', async ({ page, request }) => {
    const problems: string[] = [];
    page.on('pageerror', (err) => problems.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(msg.text());
    });
    await page.goto('/');
    await page.locator('button.mode-pill-btn').click();
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
    expect(problems).toEqual([]);

    const files = await page
      .locator('script[src], link[rel="stylesheet"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('src') ?? el.getAttribute('href') ?? ''));
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const file of files) {
      expect(file).toMatch(/^\/assets\/[\w-]+-[\w-]{8}\.(js|css)$/);
      const res = await request.get(file);
      expect(res.headers()['cache-control']).toContain('immutable');
    }
    for (const file of ['/', '/sw.js']) {
      expect((await request.get(file)).headers()['cache-control']).toContain('no-store');
    }
  });

  test('keeps the blurred top bar and follows the light and dark setting', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.top-bar')).toHaveCSS('backdrop-filter', 'blur(14px)');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 247, 251)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(11, 13, 18)');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 247, 251)');
  });
});

test.describe('The built app without a network', () => {
  test.use({ serviceWorkers: 'allow' });

  test('still opens after it was opened once', async ({ page, context }) => {
    await page.goto('/');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await page.reload();
    await expect(page.locator('button.mode-pill-btn')).toBeVisible();

    await context.setOffline(true);
    await page.reload();
    // Which screen it shows is not the point here: without its files the page would stay empty.
    await expect(page.locator('#root')).not.toBeEmpty();
    await context.setOffline(false);
  });
});
