import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { json, startProxy, type Proxy } from './servers.js';

const PNG = fs.readFileSync('tests/e2e/fixtures/tiny.png');
const text = (name: string, content: string, mimeType = 'text/plain') => ({
  name,
  mimeType,
  buffer: Buffer.from(content),
});
const lease = text('lease.md', '# Lease\n\nThe rent is 900 a month.\n', '');
const LONG = Array.from({ length: 9_000 }, (_, i) => `entry ${i}`).join('\n');

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const chips = (page: Page) => page.locator('.attachment-chip');
const cards = (page: Page) => page.getByRole('list', { name: 'Your files' }).getByRole('button');
type Files = Parameters<ReturnType<Page['locator']>['setInputFiles']>[0];
const add = (page: Page, files: Files) => page.locator('input.hidden-file-input').setInputFiles(files);

async function send(page: Page, question: string): Promise<void> {
  await composer(page).fill(question);
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.user-bubble').last()).toContainText(question);
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

let proxy: Proxy;
test.beforeEach(async ({ baseURL }) => {
  proxy = await startProxy(baseURL!);
});
test.afterEach(async () => {
  await proxy.stop();
});

test('text files are sent with a question and can be opened in the conversation', async ({ page }) => {
  await page.goto('/');
  await add(page, [
    { name: 'house.png', mimeType: 'image/png', buffer: PNG },
    lease,
    // Some systems take this ending for a film.
    text('a-very-long-name-for-a-small-file-with-code.ts', 'export {};', 'video/mp2t'),
  ]);
  await expect(chips(page)).toHaveCount(3);
  await expectNoSidewaysScroll(page);
  await page.getByRole('button', { name: /^Remove a-very-long-name/ }).click();
  await send(page, 'Is this rent fair');
  await expect(chips(page)).toHaveCount(0);

  await expect(cards(page)).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Your pictures' }).getByRole('button')).toHaveCount(1);
  await expect(cards(page)).toHaveText(/^lease\.md\s*1 KB$/);
  await cards(page).click();
  const sheet = page.getByRole('dialog', { name: 'lease.md' });
  await expect(sheet.locator('pre')).toHaveText('# Lease\n\nThe rent is 900 a month.');
  await expect(sheet.getByRole('button', { name: 'Wrap lines' })).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(cards(page)).toBeFocused();

  await page.reload();
  await expect(cards(page)).toHaveCount(1);
});

test('the owner sees before and after sending that a long file is shortened', async ({ page }) => {
  await page.goto('/');
  await add(page, [text('server.log', LONG)]);
  await expect(page.getByText(/only get the beginning and the end/)).toBeVisible();
  await send(page, 'What went wrong');
  await expect(page.getByText(/"server\.log" is long, so the agents only get/)).toBeVisible();
  await expect(cards(page)).toHaveText(/Shortened$/);
  await cards(page).click();
  const sheet = page.getByRole('dialog', { name: 'server.log' });
  await expect(sheet.getByText(/agents only got the text below/)).toBeVisible();
  await expect(sheet.locator('pre')).toContainText('characters left out here');
  await expectNoSidewaysScroll(page);
});

test('the message box stays in view next to files while the keyboard is open', async ({ page }) => {
  await page.goto('/');
  await page.locator('button.mode-pill-btn').click();
  const modes = page.getByRole('dialog');
  await modes.getByRole('button', { name: /^Ask Selected/ }).click();
  await modes.getByRole('button', { name: 'Done' }).click();
  await add(page, [text('server.log', LONG), lease, text('prices.csv', 'rye,5.90')]);
  await expect(chips(page)).toHaveCount(3);
  await page.setViewportSize({ width: 360, height: 340 });
  await composer(page).fill('What is in here?\nAnd what is missing?\nPlease list it.');
  const sendButton = page.getByRole('button', { name: 'Send prompt' });
  await expect(composer(page)).toBeInViewport({ ratio: 1 });
  await expect(sendButton).toBeInViewport({ ratio: 1 });
  // The files are above it, a short way up.
  const remove = page.getByRole('button', { name: 'Remove prices.csv' });
  await remove.click();
  await expect(chips(page)).toHaveCount(2);
  await sendButton.click();
  await expect(cards(page)).toHaveCount(2);
});

for (const theme of ['light', 'dark'] as const) {
  test(`the names of sent files are easy to read in ${theme} colors`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto('/');
    await add(page, [lease]);
    await send(page, 'Is this rent fair');
    const contrast = await cards(page).evaluate((el) => {
      const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const light = (...colors: string[]) => {
        for (const color of colors) {
          pixel.fillStyle = color;
          pixel.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = [...pixel.getImageData(0, 0, 1, 1).data].map((n) =>
          n / 255 <= 0.04045 ? n / 255 / 12.92 : ((n / 255 + 0.055) / 1.055) ** 2.4,
        );
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const color = (at: Element) => getComputedStyle(at).backgroundColor;
      const back = light(color(el.closest('.user-bubble')!), color(el));
      return (light(getComputedStyle(el).color) + 0.05) / (back + 0.05);
    });
    expect(contrast).toBeGreaterThan(4.5);
  });
}

test('files that cannot be used are refused in plain words, and the others are kept', async ({ page }) => {
  await page.goto('/');
  await add(page, [text('bill.docx', 'x', 'application/msword'), lease]);
  await expect(page.getByText(/"bill\.docx" cannot be added\. You can add pictures, PDFs and text files/)).toBeVisible();
  await expect(chips(page)).toHaveCount(1);
  await add(page, [text('huge.txt', 'x'.repeat(600 * 1024))]);
  await expect(page.getByText(/"huge\.txt" is too big/)).toBeVisible();
  await add(page, [text('b.txt', 'b'), text('c.txt', 'c'), text('d.txt', 'd')]);
  await expect(page.getByText(/up to 3 pictures and 3 other files/)).toBeVisible();
  await expect(chips(page)).toHaveCount(3);
});

test('a message that the Mac refuses because of a file stays in the box', async ({ page }) => {
  await page.goto('/');
  await add(page, [text('credentials.json', '{"user":"me"}', 'application/json')]);
  await composer(page).fill('What is in here');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.getByText(/file for passwords or keys/)).toBeVisible();
  await expect(composer(page)).toHaveValue('What is in here');
  await expect(chips(page)).toHaveCount(1);
});

test('a file that cannot be opened leaves a quiet note', async ({ page }) => {
  await page.goto(proxy.url);
  await add(page, [lease]);
  await send(page, 'Is this rent fair');
  await expect(cards(page)).toContainText('1 KB');
  proxy.instead = (path) => (path.startsWith('/api/attachments/') ? 'drop' : null);
  await cards(page).click();
  await expect(cards(page)).toContainText('Not opened. Tap to try again');
  proxy.instead = (path) =>
    path.startsWith('/api/attachments/') ? json(404, { error: { code: 'NOT_FOUND', message: 'Gone.' } }) : null;
  await cards(page).click();
  await expect(cards(page)).toContainText('No longer there');
  await expect(cards(page)).toBeDisabled();
});
