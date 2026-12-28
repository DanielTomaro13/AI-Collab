import { expect, test, type Page } from '@playwright/test';
import { japanese, line, lines, makePdf, type MadePage } from '../pdf-maker.js';

const pdf = (name: string, pages: MadePage[] | Buffer, options?: { password: string }) => ({
  name,
  mimeType: 'application/pdf',
  buffer: Buffer.isBuffer(pages) ? pages : makePdf(pages, options),
});
const LETTER = lines(60, 100, [
  'Dear tenant, the rent for your flat goes up by three per cent next year, because the',
  'landlord has to pay more for heating, water and repairs of the roof.',
]);
const BILL =
  line(60, 100, 'Rent') + line(480, 100, '900.00', { right: true }) +
  line(60, 120, 'Heating') + line(480, 120, '85.50', { right: true });
const lease = pdf('lease.pdf', [{ content: LETTER }, { content: BILL }]);
const scan = pdf('old letter.pdf', [{ scan: 'flate' }, { scan: 'fax' }]);
const locked = pdf('bank.pdf', [{ content: LETTER }], { password: 'open sesame' });

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const sendButton = (page: Page) => page.getByRole('button', { name: 'Send prompt' });
const chips = (page: Page) => page.locator('.attachment-chip');
const reading = (page: Page) => page.getByText('Reading…');
const cards = (page: Page) => page.getByRole('list', { name: 'Your files' }).getByRole('button');
type Files = Parameters<ReturnType<Page['locator']>['setInputFiles']>[0];
const add = (page: Page, files: Files) => page.locator('input.hidden-file-input').setInputFiles(files);

async function send(page: Page, question: string): Promise<void> {
  await composer(page).fill(question);
  await sendButton(page).click();
  await expect(page.locator('.user-bubble').last()).toContainText(question);
}

/** What the agents got, as the owner sees it after a tap on the card. */
async function openCard(page: Page, name: string): Promise<string> {
  await cards(page).filter({ hasText: name }).click();
  const sheet = page.getByRole('dialog', { name });
  const text = await sheet.locator('pre').innerText();
  await sheet.getByRole('button', { name: 'Close' }).click();
  return text;
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test('the text of a PDF is read on the phone and can be opened in the conversation', async ({ page }) => {
  const asked: string[] = [];
  const problems: string[] = [];
  page.on('request', (request) => asked.push(request.url()));
  page.on('pageerror', (err) => problems.push(err.message));
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  // The part that reads PDFs is large, so it waits until it is needed.
  expect(asked.filter((url) => /pdf/.test(url))).toEqual([]);
  await add(page, [lease]);
  await expect(chips(page)).toHaveText(['lease.pdf']);
  await expect(reading(page)).toHaveCount(0);
  await send(page, 'What do I pay now');

  await expect(cards(page)).toHaveText(/^lease\.pdf\s*1 KB of text$/);
  expect(await openCard(page, 'lease.pdf')).toBe(
    [
      '[Text of a PDF with 2 pages. Pictures in it are not included.]',
      '[Page 1 of 2]\nDear tenant, the rent for your flat goes up by three per cent next year, because the landlord has to pay more for heating, water and repairs of the roof.',
      '[Page 2 of 2]\nRent | 900.00\nHeating | 85.50',
    ].join('\n\n'),
  );
  expect(problems).toEqual([]);
});

test('several PDFs are read one after the other, also with Japanese text', async ({ page }) => {
  // Safari has no loop over the parts of a stream.
  await page.addInitScript(() => {
    delete (ReadableStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator];
    delete (ReadableStream.prototype as unknown as Record<string, unknown>).values;
  });
  await page.goto('/');
  await add(page, [lease, pdf('nihon.pdf', [{ content: japanese(60, 100, '93fa967b8cea') }])]);
  await expect(chips(page)).toHaveCount(2);
  await expect(reading(page)).toHaveCount(0);
  await send(page, 'What are these');
  await expect(cards(page)).toHaveCount(2);
  expect(await openCard(page, 'nihon.pdf')).toContain('日本語');
});

test('the pages of a scan can be sent as pictures', async ({ page }) => {
  await page.goto('/');
  await add(page, [scan]);
  await expect(page.getByText(/No text can be read in this PDF\. It may be a scan/)).toBeVisible();
  await composer(page).fill('What does the letter say');
  await expect(sendButton(page)).toBeDisabled();
  await expectNoSidewaysScroll(page);
  await page.getByRole('button', { name: 'Add 2 pages as pictures' }).click();
  await expect(chips(page)).toHaveCount(3);
  await expect(chips(page).locator('img')).toHaveCount(2);
  await expect(chips(page).getByRole('img', { name: 'Page 1 of old letter' })).toBeVisible();
  // The bar in the middle of each page is black, and its margin is white.
  for (const img of await chips(page).locator('img').all()) {
    expect(
      await img.evaluate((el: HTMLImageElement) => {
        const canvas = document.createElement('canvas');
        [canvas.width, canvas.height] = [el.naturalWidth, el.naturalHeight];
        const context = canvas.getContext('2d')!;
        context.drawImage(el, 0, 0);
        const shade = (share: number) => context.getImageData(el.naturalWidth * share, el.naturalHeight / 2, 1, 1).data[0]!;
        return { height: el.naturalHeight, middle: shade(0.5) < 40, margin: shade(0.1) > 215 };
      }),
    ).toEqual({ height: 1600, middle: true, margin: true });
  }
  await send(page, 'What does the letter say');
  await expect(page.getByRole('list', { name: 'Your pictures' }).getByRole('button')).toHaveCount(2);
  expect(await openCard(page, 'old letter.pdf')).toBe(
    '[This PDF has 2 pages and no text that can be read. They were added as pictures.]',
  );
});

test('it is said what to do with a scan when nobody can look at pictures', async ({ page }) => {
  await page.route('**/api/providers/health**', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const health of body.providers) {
      health.capabilities.supportsImages = false;
      health.hasApiFallback = false;
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  await add(page, [scan]);
  await expect(page.getByText(/No agent that is ready can look at pictures\. .* copy it and paste it here\./)).toBeVisible();
  await expect(page.getByRole('button', { name: /as pictures/ })).toHaveCount(0);
});

test('a PDF with a password asks for it, and sends it to nobody', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', (request) => sent.push(`${request.url()} ${request.postData() ?? ''}`));
  await page.goto('/');
  await add(page, [locked]);
  const field = page.getByLabel('Password of bank.pdf');
  await field.fill('sesame street');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByText('That password is not right. Try again.')).toBeVisible();
  await expectNoSidewaysScroll(page);
  await field.fill('open sesame');
  await field.press('Enter');
  await expect(field).toHaveCount(0);
  await expect(reading(page)).toHaveCount(0);
  await send(page, 'What is this about');
  expect(await openCard(page, 'bank.pdf')).toContain('Dear tenant, the rent for your flat');
  expect(sent.filter((request) => /sesame/.test(request))).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('sesame');
});

test('PDFs that cannot be read are refused in plain words, and the others are kept', async ({ page }) => {
  await page.goto('/');
  const cases: [Files, RegExp][] = [
    [pdf('odd.pdf', Buffer.from('<html>Please sign in</html>')), /"odd\.pdf" is not really a PDF/],
    [pdf('half.pdf', lease.buffer.subarray(0, 300)), /"half\.pdf" is damaged and cannot be read/],
    [pdf('none.pdf', Buffer.alloc(0)), /"none\.pdf" is empty\./],
    [pdf('blank.pdf', [{}, {}]), /"blank\.pdf" is empty: there is nothing on its pages/],
    [pdf('huge.pdf', Buffer.concat([lease.buffer, Buffer.alloc(31 * 1024 * 1024)])), /"huge\.pdf" is too big\. A PDF can have up to 30 MB/],
  ];
  await add(page, [lease]);
  for (const [file, message] of cases) {
    await add(page, file);
    await expect(page.getByText(message)).toBeVisible();
    await expect(chips(page)).toHaveText(['lease.pdf']);
  }
});

test('the owner sees which pages of a long PDF the agents get, and which pages have no text', async ({ page }) => {
  const full = Array.from({ length: 50 }, (_, i) => `Line ${i + 1} has some words that are only here to fill the page.`);
  const pages = Array.from({ length: 200 }, (_, i): MadePage => (i === 2 ? { scan: 'flate' } : { content: lines(60, 60, full) }));
  await page.goto('/');
  await add(page, [pdf('contract.pdf', pages)]);
  await expect(page.getByText('Page 3 of "contract.pdf" has no text that can be read')).toBeVisible();
  await expect(page.getByText(/only get the beginning and the end/)).toBeVisible();
  await expectNoSidewaysScroll(page);
  await send(page, 'Can I leave earlier');
  await expect(page.getByText(/"contract\.pdf" is long, so the agents only get pages 1 to \d+ and \d+ to 200 of 200/)).toBeVisible();
  await expect(cards(page)).toHaveText(/of text · Shortened$/);
  expect(await openCard(page, 'contract.pdf')).toMatch(/\[Pages \d+ to \d+ are left out here\]/);
});

test('a PDF can be taken out while it is read', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/pdf-reader/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/');
  await composer(page).fill('What is this');
  await add(page, [lease, locked]);
  await expect(reading(page)).toHaveCount(2);
  await expect(sendButton(page)).toBeDisabled();
  await page.getByRole('button', { name: 'Remove lease.pdf' }).click();
  release();
  await expect(page.getByLabel('Password of bank.pdf')).toBeVisible();
  await page.getByRole('button', { name: 'Remove bank.pdf' }).click();
  await expect(chips(page)).toHaveCount(0);
  await expect(sendButton(page)).toBeEnabled();
});

test('it is said when the part that reads PDFs cannot be loaded', async ({ page }) => {
  await page.route(/pdf-reader/, (route) => route.abort());
  await page.goto('/');
  await add(page, [lease]);
  await expect(page.getByText(/part of the app that reads PDFs did not load/)).toBeVisible();
  await expect(chips(page)).toHaveCount(0);
});

test.describe('without a network', () => {
  test.use({ serviceWorkers: 'allow' });

  test('a PDF can still be added once one was read before', async ({ page, context }) => {
    await page.goto('/');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await page.reload();
    await add(page, [lease]);
    await expect(chips(page)).toHaveText(['lease.pdf']);
    await expect(reading(page)).toHaveCount(0);
    await context.setOffline(true);
    await page.reload();
    await add(page, [lease]);
    await expect(chips(page)).toHaveText(['lease.pdf']);
    await expect(reading(page)).toHaveCount(0);
    await context.setOffline(false);
  });
});
