import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const PNG = fs.readFileSync('tests/e2e/fixtures/tiny.png');
const file = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG });
const isPicture = '**/api/attachments/*';
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const tiles = (page: Page) => page.getByRole('list', { name: 'Your pictures' });
const tile = (page: Page, name: RegExp) => tiles(page).getByRole('button', { name });
const loaded = (page: Page, name: RegExp) =>
  tile(page, name).locator('img').evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0));

for (let i = 0; i < 25; i++) {
  test(`pictures ${i}`, async ({ page }) => {
    const t0 = Date.now();
    const log: string[] = [];
    const say = (what: string) => log.push(`${Date.now() - t0} ${what}`);
    const short = (url: string) => url.split('/').pop()!.slice(-6);
    page.on('request', (r) => /attachments|threads\/[^/]+$/.test(r.url()) && say(`request ${r.method()} ${r.resourceType()} ${short(r.url())}`));
    page.on('requestfailed', (r) => /attachments/.test(r.url()) && say(`failed ${r.method()} ${short(r.url())} ${r.failure()?.errorText}`));
    page.on('response', (r) => /attachments/.test(r.url()) && say(`response ${r.status()} ${r.request().method()} ${short(r.url())}`));
    page.on('console', (m) => m.text().startsWith('TILE') && say(m.text()));
    await page.addInitScript(() => {
      let last = '';
      const look = () => {
        const now = [...document.querySelectorAll('.sent-pictures li')]
          .map((li) => {
            const img = li.querySelector('img');
            return img ? `img complete=${img.complete} width=${img.naturalWidth}` : li.textContent;
          })
          .join(' | ');
        if (now !== last) console.log('TILE', (last = now));
      };
      setInterval(look, 10);
      for (const type of ['error', 'load'])
        addEventListener(type, (e) => e.target instanceof HTMLImageElement && console.log('TILE', type, e.target.src.slice(-6)), true);
    });
    await page.goto('/');
    await page.locator('input.hidden-file-input').setInputFiles([file('menu.png'), file('street.png')]);
    await expect(page.locator('.attachment-chip')).toHaveCount(2);
    await composer(page).fill('Which of these two places is better');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page.locator('.user-bubble')).toContainText('Which of these two places');
    await expect.poll(() => loaded(page, /menu/)).toBeGreaterThan(0);
    const first = await tile(page, /menu/).locator('img').getAttribute('src');
    await page.route(isPicture, (route) => {
      say(`route ${route.request().method()} ${short(route.request().url())}`);
      return route.request().url().endsWith(first!)
        ? route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Gone.' } } })
        : route.abort();
    });
    say('reload');
    await page.reload();
    say('reloaded');
    const ok = await tile(page, /not loaded/).waitFor({ timeout: 5000 }).then(() => true, () => false);
    console.log(`PICTURES ${i} ${ok ? 'ok' : 'BAD'} ${Date.now() - t0}`);
    if (!ok || i < 2) console.log(log.map((l) => `   ${i}: ${l}`).join('\n'));
  });
}

const isApi = (url: URL) => url.pathname.startsWith('/api/');
for (let i = 0; i < 20; i++) {
  test(`signed out ${i}`, async ({ page }) => {
    const t0 = Date.now();
    let at = 'start';
    const step = async <T>(name: string, work: Promise<T>): Promise<T> => {
      at = name;
      return Promise.race([
        work,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`stuck at ${name}`)), 9000)),
      ]);
    };
    try {
      await step('goto', page.goto('/'));
      await step('fill', composer(page).fill('Not for everyone'));
      await step('send', page.getByRole('button', { name: 'Send prompt' }).click());
      await step('answer', expect(page.locator('.message-card-footer')).toBeVisible());
      const id = new URL(page.url()).pathname;
      await step('home', page.goto('/'));
      await step('text', composer(page).fill('Still my text'));
      await step('route', page.route(isApi, (route) =>
        new URL(route.request().url()).pathname === '/api/auth/status'
          ? route.fulfill({ json: { authenticated: false, accessEnded: 'expired' } })
          : route.fulfill({ status: 401, json: { error: { code: 'AUTH_UNPAIRED', message: 'Pair this device first.' } } })));
      await step('event', page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); }));
      await step('sign-in', expect(page.getByRole('heading', { name: 'Connect this device' })).toBeVisible());
      await step('unroute 1', page.unroute(isApi));
      await step('route 2', page.route(isApi, (route) => route.abort()));
      await step('goto conversation', page.goto(id));
      await step('cannot be reached', expect(page.getByRole('heading', { name: 'Your Mac cannot be reached' })).toBeVisible());
      await step('unroute 2', page.unroute(isApi));
      await step('goto home', page.goto('/'));
      await step('text back', expect(composer(page)).toHaveValue('Still my text'));
      console.log(`SIGNEDOUT ${i} ok ${Date.now() - t0}`);
    } catch (err) {
      console.log(`SIGNEDOUT ${i} BAD at "${at}" ${Date.now() - t0} ${String(err).split('\n')[0]}`);
    }
  });
}
