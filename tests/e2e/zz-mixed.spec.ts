import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test as base, type Page } from '@playwright/test';

const PNG = fs.readFileSync('tests/e2e/fixtures/tiny.png');
const file = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG });
const tiles = (page: Page) => page.getByRole('list', { name: 'Your pictures' });
const tile = (page: Page, name: RegExp) => tiles(page).getByRole('button', { name });
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

type Handle = (req: http.IncomingMessage, res: http.ServerResponse, path: string) => boolean;
interface Link { url: string; handle: Handle; beats: { at: number; state: string }[]; seen: string[] }

/** Nothing is intercepted by the test tool: this server answers, and the page reports to it. */
const test = base.extend<{ link: Link }>({
  link: async ({ baseURL, page }, use) => {
    const to = new URL(baseURL!);
    const t0 = Date.now();
    const link: Link = { url: '', handle: () => false, beats: [], seen: [] };
    const server = http.createServer((req, res) => {
      const path = req.url ?? '';
      if (path.startsWith('/__beat')) {
        link.beats.push({ at: Date.now(), state: decodeURIComponent(path.split('?')[1] ?? '') });
        res.writeHead(204).end();
        return;
      }
      if (path.startsWith('/api/')) link.seen.push(`${Date.now() - t0} ${req.method} ${path.slice(0, 60)}`);
      if (link.handle(req, res, path)) return;
      const headers = { ...req.headers, host: to.host };
      if (headers.origin) headers.origin = to.origin;
      if (headers.referer) headers.referer = to.origin;
      const onward = http.request({ host: to.hostname, port: to.port, method: req.method, path, headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        res.flushHeaders();
        answer.pipe(res);
      });
      onward.on('error', () => res.destroy());
      res.on('close', () => onward.destroy());
      req.pipe(onward);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    link.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await page.addInitScript((record: boolean) => {
      const log: string[] = ((window as unknown as { __log: string[] }).__log = []);
      const say = (what: string) => log.push(`${Math.round(performance.now())} ${what}`);
      if (record) {
      for (const type of ['focus', 'blur', 'beforeinput', 'input', 'pagehide', 'load', 'visibilitychange'])
        addEventListener(type, (e) => {
          const el = e.target as HTMLTextAreaElement;
          say(`${type} ${el.tagName ?? 'window'} value=${el.value?.length} hasFocus=${document.hasFocus()} trusted=${e.isTrusted}`);
        }, true);
      const own = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!;
      Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
        ...own,
        set(v: string) {
          say(`value set to ${v.length} (was ${own.get!.call(this).length})`);
          own.set!.call(this, v);
        },
      });
      for (const name of ['setItem', 'removeItem', 'clear'] as const) {
        const real = Storage.prototype[name] as (...a: string[]) => void;
        Storage.prototype[name] = function (this: Storage, ...a: string[]) {
          if (name === 'clear' || a[0]?.includes('draft')) say(`${name} ${a[0]} ${a[1]?.length}`);
          real.apply(this, a);
        } as never;
      }
      let known: Element | null = null;
      new MutationObserver(() => {
        const now = document.querySelector('textarea');
        if (now !== known) say(`box ${known ? (now ? 'REPLACED' : 'REMOVED') : 'appears'}`);
        known = now;
      }).observe(document, { childList: true, subtree: true });
      }
      setInterval(() => {
        const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send prompt"]');
        const state = [
          location.pathname.slice(0, 8),
          `text=${document.querySelector('textarea')?.value.length}`,
          `send=${send ? (send.disabled ? 'off' : 'on') : 'none'}`,
          `cards=${document.querySelectorAll('.message-card').length}`,
          `tiles=${[...document.querySelectorAll('.sent-pictures li')].map((li) => li.textContent || `img${li.querySelector('img')?.naturalWidth}`).join('/')}`,
          document.querySelector('h1,h2')?.textContent?.slice(0, 30),
        ].join(' ');
        void fetch(`/__beat?${encodeURIComponent(state)}`, { cache: 'no-store' }).catch(() => {});
      }, 150);
    }, process.env.RECORD === '1');
    await use(link);
    server.closeAllConnections();
    server.close();
  },
});

async function run(name: string, page: Page, link: Link, work: (step: <T>(n: string, w: Promise<T>) => Promise<T>) => Promise<void>) {
  const t0 = Date.now();
  let at = 'start';
  const step = <T>(n: string, w: Promise<T>): Promise<T> => {
    at = n;
    return Promise.race([w, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stuck')), 9000))]);
  };
  try {
    await work(step);
    console.log(`${name} ok ${Date.now() - t0}`);
  } catch (err) {
    const now = Date.now();
    const recent = link.beats.filter((b) => b.at > now - 4000);
    const tool = await Promise.race([
      page.evaluate(() => 1).then(() => 'answers', () => 'error'),
      new Promise((resolve) => setTimeout(() => resolve('SILENT'), 3000)),
    ]);
    console.log(`${name} BAD at "${at}" ${now - t0} page reports in the last 4 s: ${recent.length}, tool ${tool}, ${String(err).split('\n')[0]}`);
    const inPage = await Promise.race([
      page.evaluate(() => (window as unknown as { __log: string[] }).__log).catch(() => ['none']),
      new Promise<string[]>((resolve) => setTimeout(() => resolve(['silent']), 3000)),
    ]);
    console.log(inPage.map((l) => `   | ${l}`).join('\n'));
    console.log(`   last: ${link.beats.at(-1)?.state} (${now - (link.beats.at(-1)?.at ?? 0)} ms ago)`);
    console.log(`   asked: ${link.seen.slice(-8).join(' ; ')}`);
  }
}

for (let i = 0; i < (process.env.PICS === '1' ? 40 : 0); i++) {
  test(`pictures ${i}`, async ({ page, link }) => {
    await run('PICTURES', page, link, async (step) => {
      await step('goto', page.goto(link.url));
      await step('files', page.locator('input.hidden-file-input').setInputFiles([file('menu.png'), file('street.png')]));
      await step('chips', expect(page.locator('.attachment-chip')).toHaveCount(2));
      await step('fill', composer(page).fill('Which of these two places is better'));
      await step('send', page.getByRole('button', { name: 'Send prompt' }).click());
      await step('tile', expect(tile(page, /menu/)).toBeVisible());
      const first = await step('src', tile(page, /menu/).locator('img').getAttribute('src'));
      link.handle = (req, res, path) => {
        if (!path.startsWith('/api/attachments/')) return false;
        if (path === first) res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"NOT_FOUND","message":"Gone."}}');
        else res.destroy();
        return true;
      };
      await step('reload', page.reload());
      await step('gone', expect(tiles(page).getByText('No longer there')).toBeVisible({ timeout: 8000 }));
      await step('not loaded', expect(tile(page, /not loaded/)).toHaveText('Not loaded. Tap to try again', { timeout: 8000 }));
      link.handle = () => false;
      await step('tap', tile(page, /not loaded/).click());
      await step('there', expect.poll(() => tile(page, /street/).locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 8000 }).toBeGreaterThan(0));
    });
  });
}

for (let i = 0; i < 80; i++) {
  test(`signed out ${i}`, async ({ page, link }) => {
    await run('SIGNEDOUT', page, link, async (step) => {
      await step('goto', page.goto(link.url));
      await step('fill', composer(page).fill('Not for everyone'));
      await step('typed 1', expect(composer(page)).toHaveValue('Not for everyone', { timeout: 2500 }));
      await step('send', page.getByRole('button', { name: 'Send prompt' }).click());
      await step('answer', expect(page.locator('.message-card-footer')).toBeVisible({ timeout: 8000 }));
      const id = new URL(page.url()).pathname;
      await step('home', page.goto(link.url));
      await step('text', composer(page).fill('Still my text'));
      await step('typed 2', expect(composer(page)).toHaveValue('Still my text', { timeout: 2500 }));
      link.handle = (_req, res, path) => {
        if (!path.startsWith('/api/')) return false;
        const status = path === '/api/auth/status';
        res.writeHead(status ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status ? { authenticated: false, accessEnded: 'expired' } : { error: { code: 'AUTH_UNPAIRED', message: 'Pair this device first.' } }));
        return true;
      };
      await step('event', page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); }));
      await step('sign-in', expect(page.getByRole('heading', { name: 'Connect this device' })).toBeVisible({ timeout: 8000 }));
      link.handle = (_req, res, path) => path.startsWith('/api/') && (res.destroy(), true);
      await step('goto conversation', page.goto(link.url + id));
      await step('cannot be reached', expect(page.getByRole('heading', { name: 'Your Mac cannot be reached' })).toBeVisible({ timeout: 8000 }));
      link.handle = () => false;
      await step('goto home', page.goto(link.url));
      await step('text back', expect(composer(page)).toHaveValue('Still my text', { timeout: 8000 }));
    });
  });
}
