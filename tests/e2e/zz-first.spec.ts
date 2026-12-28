import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test as base, type Page } from '@playwright/test';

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
      if (path === '/__bare') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>Bare</title><meta name="viewport" content="width=device-width"><div id="root"></div>
<script type="module">
  await fetch('/api/auth/status');
  const box = document.createElement('textarea');
  box.setAttribute('aria-label', 'Message prompt');
  document.getElementById('root').append(box);
  await Promise.all(['/api/threads', '/api/providers/health', '/api/profiles', '/api/access', '/api/usage'].map((p) => fetch(p)));
</script>`);
        return;
      }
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
    await page.addInitScript(() => {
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
    });
    await use(link);
    server.closeAllConnections();
    server.close();
  },
});

const TEXT = 'Not for everyone';

for (let i = 0; i < Number(process.env.TIMES ?? 110); i++) {
  for (const [name, path, how] of [
    ['APP-FILL', '/', 'fill'],
    ['REACT-FILL', '/zz/zz.html', 'fill'],
  ] as const) {
    test(`${name} ${i}`, async ({ page, link }) => {
      await page.goto(link.url + path);
      if (how === 'fill') await composer(page).fill(TEXT);
      else {
        await composer(page).click();
        await page.keyboard.type(TEXT);
      }
      const atOnce = await composer(page).inputValue();
      await page.waitForTimeout(500);
      const later = await composer(page).inputValue();
      if (later === TEXT) {
        console.log(`${name} ok`);
        if (i === 0) console.log((await page.evaluate(() => (window as unknown as { __log: string[] }).__log)).map((l) => `   | ${l}`).join('\n'));
        return;
      }
      const state = await page.evaluate(() => {
        const counts = (performance as unknown as { eventCounts?: Map<string, number> }).eventCounts;
        return {
          log: [...((window as unknown as { __log?: string[] }).__log ?? [])],
          active: document.activeElement?.tagName,
          hasFocus: document.hasFocus(),
          drafts: Object.keys(localStorage).filter((k) => k.includes('draft')).map((k) => localStorage.getItem(k)?.length),
          events: counts ? ['focusin', 'beforeinput', 'input', 'keydown', 'touchstart', 'click'].map((e) => `${e}=${counts.get(e)}`) : 'none',
        };
      });
      await composer(page).fill(TEXT);
      const again = await composer(page).inputValue();
      console.log(`${name} BAD at once "${atOnce}", later "${later}", second try "${again}" ${JSON.stringify({ ...state, log: undefined })}\n${state.log.map((l) => `   | ${l}`).join('\n')}`);
    });
  }
}
