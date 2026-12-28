import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';

// Temporary: measures how the app gets back after the Mac slept.
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

for (const which of ['now', 'new'] as const) {
  test.describe(`worker ${which}`, () => {
    test.use({ serviceWorkers: 'allow' });
    test(`retry after sleep, worker ${which}`, async ({ page, baseURL }) => {
      test.setTimeout(90_000);
      const start = Date.now();
      const lines: string[] = [];
      const say = (text: string) => lines.push(`${String(Date.now() - start).padStart(6)} ${text}`);
      const to = new URL(baseURL!);
      let hang = false;
      let held = 0;
      const server = http.createServer((req, res) => {
        say(`${hang ? 'HELD' : 'ask '} ${req.method} ${req.url} port ${req.socket.remotePort}`);
        res.on('close', () => say(`     closed ${req.url} ended=${res.writableEnded}`));
        if (hang) {
          held += 1;
          return;
        }
        if (which === 'new' && req.url === '/sw.js') {
          res.writeHead(200, { 'content-type': 'text/javascript' }).end(fs.readFileSync('tests/e2e/zz-sw.js'));
          return;
        }
        const headers = { ...req.headers, host: to.host };
        if (headers.origin) headers.origin = to.origin;
        if (headers.referer) headers.referer = to.origin;
        const onward = http.request(
          { host: to.hostname, port: to.port, method: req.method, path: req.url, headers },
          (answer) => {
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            res.flushHeaders();
            answer.pipe(res);
          },
        );
        onward.on('error', () => res.destroy());
        res.on('close', () => onward.destroy());
        req.pipe(onward);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        await page.goto(url);
        await page.evaluate(async () => {
          const { active } = await navigator.serviceWorker.ready;
          if (active!.state === 'activated') return;
          await new Promise<void>((r) => active!.addEventListener('statechange', () => active!.state === 'activated' && r()));
        });
        await page.reload();
        await composer(page).fill('For the train');
        await page.getByRole('button', { name: 'Send prompt' }).click();
        await expect(page.locator('.message-card-footer')).toBeVisible();
        say('--- sleep');
        hang = true;
        await page.reload({ waitUntil: 'commit' });
        await expect(page.locator('.user-bubble')).toContainText('For the train', { timeout: 10_000 });
        await expect(page.locator('.status-banner')).toContainText('Your Mac cannot be reached');
        say(`--- awake, held ${held}`);
        hang = false;
        await page.getByRole('button', { name: 'Retry' }).click();
        for (let i = 0; i < 40; i += 1) {
          const banner = await page.locator('.status-banner').allInnerTexts();
          if (i % 4 === 0) say(`    banner ${JSON.stringify(banner)}`);
          if (banner.length === 0) break;
          await page.waitForTimeout(500);
        }
        say(`--- end, banners ${await page.locator('.status-banner').count()}`);
      } finally {
        console.log(`WORKER ${which}\n${lines.join('\n')}`);
        server.close();
        server.closeAllConnections();
      }
    });
  });
}
