import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { DbClient } from '../../src/server/db/client.js';
import { MemoryStore } from '../../src/server/memory/store.js';
import type { ThreadDetailResponse } from '../../src/web/lib/api.js';
import { aiRow } from './ais.js';
import { FakeMemory, someMemory } from './fakes-memory.js';
import { emit, fakeMessage, fakeRun, fakeThread, openFake, type FakeConversation } from './fakes.js';
import { openList } from './list.js';
import { expectSavedOnDevice } from './saved.js';
import { startOwnServer, type OwnServer } from './servers.js';

/** What the AIs remember: the line below an answer, the page "Remembered", and "Remember this" at a message. */

const ASKED = 'What should our bread cost next year? From now on use euros.';
const SENTENCE = 'From now on use euros.';

const talk = (answer = 'A loaf for 3.40 euros covers it.'): FakeConversation => ({
  thread: fakeThread({ title: 'Menu prices', defaultMode: 'parallel', defaultAgents: ['claude'] }),
  runs: [fakeRun({ mode: 'parallel', status: 'completed', selectedAgents: ['claude'], finishedAt: Date.now() - 5_000 })],
  messages: [
    fakeMessage({ id: 'asked', role: 'user', kind: 'prompt', agentId: null, typed: true, content: ASKED }),
    fakeMessage({ id: 'answer', content: answer }),
  ],
  rounds: [],
  workItems: [],
});

const card = (page: Page): Locator => page.locator('main .suggestion');
const press = (page: Page | Locator, name: string | RegExp): Locator => page.getByRole('button', { name, exact: typeof name === 'string' });
const field = (page: Page | Locator): Locator => page.getByRole('textbox', { name: 'What should they remember?' });
const sheet = (page: Page): Locator => page.locator('dialog.ais-sheet');
const said = (memory: { store: MemoryStore }): string[] => memory.store.lines().map(({ text, agent }) => (agent ? `${agent}: ${text}` : text));

async function openRemembered(page: Page): Promise<Locator> {
  // On a computer it is always open.
  if (await press(page, 'Open conversations').isVisible()) await openList(page);
  await press(page, /^Your AIs/).click();
  await aiRow(page, 'Remembered').click();
  await expect(sheet(page).getByRole('heading', { name: 'Remembered' })).toBeVisible();
  return sheet(page);
}

/** A conversation in which a sentence waits below the answer. */
async function openWaiting(page: Page, conversation = talk()): Promise<FakeMemory> {
  const memory = new FakeMemory(conversation);
  memory.suggest(SENTENCE);
  await memory.serve(page);
  await openFake(page, conversation);
  await expect(card(page)).toBeVisible();
  return memory;
}

test.describe('The line below an answer', () => {
  test('a yes keeps the sentence, and can be taken back', async ({ page }) => {
    const memory = await openWaiting(page);
    await expect(card(page)).toContainText('Remember this for later?');
    await expect(card(page)).toContainText(`“${SENTENCE}”`);
    await card(page).getByLabel('For whom').selectOption({ label: 'Only Grok' });
    await press(card(page), 'Remember').click();
    await expect(card(page)).toHaveCount(0);
    expect(said(memory)).toEqual([`grok: ${SENTENCE}`]);
    await press(page, 'Undo').click();
    await expect(card(page)).toBeVisible();
    expect(said(memory)).toEqual([]);
  });

  test('a no is kept in mind, and can be taken back', async ({ page }) => {
    const memory = await openWaiting(page);
    await press(card(page), 'No').click();
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByText('It will not ask for this again.')).toBeVisible();
    expect(memory.view).toMatchObject({ lines: [], waiting: [], refused: 1 });
    await press(page, 'Undo').click();
    await expect(card(page)).toBeVisible();
    expect(memory.view.refused).toBe(0);
  });

  test('it can be put into other words first, and that can be taken back too', async ({ page }) => {
    const memory = await openWaiting(page);
    await press(card(page), 'Change').click();
    await expect(field(card(page))).toHaveValue(SENTENCE);
    await field(card(page)).fill('Prices in euros, with two digits.');
    await card(page).getByText('Only Claude').click();
    await press(card(page), 'Remember').click();
    await expect(card(page)).toHaveCount(0);
    expect(said(memory)).toEqual(['claude: Prices in euros, with two digits.']);
    await press(page, 'Undo').click();
    await expect(card(page)).toContainText(`“${SENTENCE}”`);
    expect(said(memory)).toEqual([]);
  });

  for (const [who, words] of [['in the middle', 'Paragraph 30 says'], ['at the end', 'Paragraph 40 says']] as const) {
    test(`it comes without a sound and without moving the page for somebody who reads ${who}`, async ({ page }) => {
      const conversation = talk(Array.from({ length: 40 }, (_, n) => `Paragraph ${n + 1} says something about the price of bread and butter.`).join('\n\n'));
      const memory = new FakeMemory(conversation);
      await memory.serve(page);
      await openFake(page, conversation);
      const spot = page.getByText(words);
      await spot.scrollIntoViewIfNeeded();
      if (who === 'at the end') await page.locator('main.feed-container').evaluate((el) => el.scrollTo(0, el.scrollHeight));
      const box = page.getByRole('textbox', { name: 'Message prompt' });
      await box.focus();
      const where = () => spot.evaluate((el) => Math.round(el.getBoundingClientRect().top));
      const before = await where();

      memory.suggest(SENTENCE);
      await memory.tell(page);
      await expect(card(page)).toBeAttached();
      expect(await where()).toBe(before);
      await expect(box).toBeFocused();
      expect(await card(page).locator('[aria-live], [role="alert"], [role="status"]').count()).toBe(0);
    });
  }

  test('the end of a new answer comes into view, and the line stays below it', async ({ page }) => {
    const words = (count: number) => Array.from({ length: count }, (_, n) => `Line ${n + 1} about the price of bread.`).join('\n\n');
    const conversation = talk('');
    const [asked] = conversation.messages;
    // An earlier question stands above, so that there is something to scroll.
    const earlier = { startedAt: Date.now() - 90_000, createdAt: Date.now() - 90_000, runId: 'earlier' };
    conversation.runs.unshift(fakeRun({ id: 'earlier', mode: 'parallel', status: 'completed', selectedAgents: ['claude'], startedAt: earlier.startedAt }));
    conversation.messages.unshift(
      fakeMessage({ ...earlier, id: 'asked-earlier', role: 'user', kind: 'prompt', agentId: null, content: 'And the cake?' }),
      fakeMessage({ ...earlier, id: 'answer-earlier', content: 'It can stay where it is. '.repeat(60) }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    const memory = new FakeMemory(conversation);
    await memory.serve(page);
    const [before, now] = conversation.runs;
    await openFake(page, {
      ...conversation,
      runs: [before!, { ...now!, status: 'running', finishedAt: null }],
      messages: [...conversation.messages.slice(0, 2), asked!, fakeMessage({ id: 'answer', content: words(4), status: 'streaming' })],
    });
    await expect(page.getByText('Line 4 about')).toBeVisible();
    memory.suggest(SENTENCE, { runId: now!.id });
    await memory.tell(page);
    // Not while the answer is still being written.
    await expect.poll(() => memory.looked).toBeGreaterThan(1);
    await expect(card(page)).toHaveCount(0);

    await emit(page, 'run.completed', { run: now, status: 'completed' });
    await expect(card(page)).toBeAttached();
    await emit(page, 'message.done', { message: fakeMessage({ id: 'answer', content: words(6) }) });
    await expect(page.getByText('Line 6 about')).toBeVisible();
    // What stands above the line ends where the page would end without it.
    const left = () =>
      page.locator('main.feed-container').evaluate((feed) => {
        const line = feed.querySelector('.suggestion')!;
        const below = line.getBoundingClientRect().bottom - line.previousElementSibling!.getBoundingClientRect().bottom;
        return Math.abs(feed.scrollHeight - feed.clientHeight - feed.scrollTop - below);
      });
    // Safari scrolls by whole pixels only, and heights have fractions.
    await expect.poll(left).toBeLessThan(1.5);
    // Also when the box grows with what is typed into it.
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('One\ntwo\nthree');
    await expect.poll(left).toBeLessThan(1.5);
  });

  test('another device answers it, and what is typed on this one is not lost', async ({ page, browser }) => {
    const conversation = talk();
    const memory = await openWaiting(page, conversation);
    const other = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    const second = await other.newPage();
    try {
      await memory.serve(second);
      await openFake(second, conversation);
      await press(card(second), 'Remember').click();
      await expect(card(second)).toHaveCount(0);
      await memory.tell(page);
      await expect(card(page)).toHaveCount(0);

      // Taken back there, it waits here again. This time somebody types while it is answered.
      await press(second, 'Undo').click();
      await expect(card(second)).toBeVisible();
      await memory.tell(page);
      await press(card(page), 'Change').click();
      await field(card(page)).fill('Prices in euros, please.');
      await press(card(second), 'No').click();
      await expect(card(second)).toHaveCount(0);
      const looked = memory.looked;
      await memory.tell(page);
      await expect.poll(() => memory.looked).toBeGreaterThan(looked);
      await expect(field(card(page))).toHaveValue('Prices in euros, please.');
      await press(card(page), 'Remember').click();
      await expect(card(page)).toHaveCount(0);
      expect(said(memory)).toEqual(['Prices in euros, please.']);
    } finally {
      await other.close();
    }
  });

  test('without the Mac it stays, and nothing of it can be pressed', async ({ page }) => {
    const memory = await openWaiting(page);
    memory.isAway = true;
    await page.context().setOffline(true);
    await expect(card(page)).toContainText('Needs your Mac.');
    for (const name of ['Remember', 'Change', 'No']) await expect(press(card(page), name)).toBeDisabled();
    memory.isAway = false;
    await page.context().setOffline(false);
    await expect(press(card(page), 'Remember')).toBeEnabled();
    await expect(card(page)).not.toContainText('Needs your Mac.');
  });

  test('nothing that is remembered stays on this device', async ({ page, request }) => {
    const memory = new FakeMemory();
    memory.remember('Our shop is called Morgenbrot.');
    await memory.serve(page);
    const { thread } = (await (await request.post('/api/threads', { data: { title: 'Saved without the memory' } })).json()) as { thread: { id: string } };
    await request.post(`/api/threads/${thread.id}/runs`, { data: { content: 'Say hello.', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'] } });
    await page.goto(`/t/${thread.id}`);
    await expectSavedOnDevice(page);
    await openRemembered(page);
    await expect(sheet(page).getByText('Our shop is called Morgenbrot.')).toBeVisible();
    const kept = await page.evaluate(async () => {
      const found: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const open = indexedDB.open(name!);
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        for (const store of db.objectStoreNames) {
          const all = db.transaction(store).objectStore(store).getAll();
          found.push(JSON.stringify(await new Promise((resolve) => (all.onsuccess = () => resolve(all.result)))));
        }
        db.close();
      }
      return found.join('\n');
    });
    // So that it is known to look in the right place.
    expect(kept).toContain('Say hello.');
    expect(kept).not.toContain('Morgenbrot');
    expect(kept).not.toContain('suggests');
    await request.delete(`/api/threads/${thread.id}`);
  });
});

test.describe('The page "Remembered"', () => {
  test('a line is added, changed, deleted and brought back', async ({ page }) => {
    const conversation = talk();
    const memory = new FakeMemory(conversation);
    await memory.serve(page);
    await openFake(page, conversation);
    const remembered = await openRemembered(page);
    await expect(remembered).toContainText('Nothing yet. Write something here, or tap Remember this on a message of yours.');
    await press(remembered, 'Add something').click();
    await field(remembered).fill('Answer in British English.');
    await press(remembered, 'Save').click();
    await expect(remembered.getByRole('heading', { name: 'For all AIs' })).toBeVisible();
    await expect(remembered).toContainText('written by you');

    await press(remembered, /^Answer in British English/).click();
    await remembered.getByText('Only Grok', { exact: true }).click();
    await expect(remembered).toContainText('Only Grok is told. What it writes, the others can read.');
    await press(remembered, 'Save').click();
    await expect(remembered.getByRole('heading', { name: 'Only Grok' })).toBeVisible();
    expect(said(memory)).toEqual(['grok: Answer in British English.']);

    await press(remembered, /^Answer in British English/).click();
    await press(remembered, 'Delete').click();
    await expect(remembered).toContainText('Nothing yet.');
    await expect(page.getByText('Answers that were already written stay as they are.')).toBeVisible();
    await press(page, 'Undo').click();
    await expect(remembered.getByRole('heading', { name: 'Only Grok' })).toBeVisible();
    expect(said(memory)).toEqual(['grok: Answer in British English.']);
  });

  test('everything is forgotten after a second tap', async ({ page }) => {
    const conversation = talk();
    const memory = someMemory(conversation);
    memory.suggest(SENTENCE);
    await memory.serve(page);
    await openFake(page, conversation);
    const remembered = await openRemembered(page);
    await press(remembered, 'Forget everything').click();
    await expect(remembered).toContainText('Forget all 7 things?');
    await press(remembered, 'Forget everything').click();
    await expect(remembered).toContainText('Nothing yet.');
    expect(memory.view).toMatchObject({ lines: [], waiting: [] });
  });

  test('a line leads to the message it was taken from', async ({ page }) => {
    const conversation = talk();
    const memory = new FakeMemory(conversation);
    memory.remember('Prices in euros.', { messageId: 'asked' });
    await memory.serve(page);
    await openFake(page, conversation);
    const remembered = await openRemembered(page);
    await press(remembered, '“Menu prices”').click();
    await expect(remembered).toBeHidden();
    await expect(page.locator('.user-bubble')).toBeInViewport();
  });

  test('everything fits, also on a small phone with very large text and on a computer', async ({ page }) => {
    test.setTimeout(120_000);
    const conversation = talk();
    const memory = someMemory(conversation);
    // One without a gap, as an address is.
    memory.remember(`example.invalid/${'prices-of-bread-'.repeat(9)}`, { messageId: 'asked' });
    memory.suggest(`Always look at example.invalid/${'prices-of-bread-'.repeat(8)} first.`);
    await memory.serve(page);
    for (const [width, height, size] of [[390, 844, '16px'], [360, 640, '32px'], [1280, 800, '16px']] as const) {
      await page.setViewportSize({ width, height });
      await openFake(page, conversation);
      await page.evaluate((px) => (document.documentElement.style.fontSize = px), size);
      const inside = async (what: Locator) => {
        await expect(what).toBeVisible();
        const { over, small } = await what.evaluate((el) => {
          const pressable = [...el.querySelectorAll('button, input, select, textarea, summary')].filter((one) => !one.closest('p'));
          return {
            over: [el, document.documentElement, ...el.querySelectorAll('.sheet-body')].map((one) => one.scrollWidth - one.clientWidth),
            // A choice is as large as the label around it.
            small: pressable
              .map((one) => one.closest('label') ?? one)
              .filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().height < 44)
              .map((one) => one.textContent!.trim() || one.getAttribute('aria-label')),
          };
        });
        expect(Math.max(...over), `${width} with ${size} is too wide`).toBeLessThanOrEqual(0);
        expect(small, `${width} with ${size}`).toEqual([]);
      };
      await inside(card(page));
      await press(card(page), 'Change').click();
      await inside(card(page));
      await press(card(page), 'Cancel').click();
      await press(page, 'More for this message').click();
      await press(page, /^Remember this/).click();
      await inside(page.getByRole('dialog', { name: 'Remember this' }));
      await press(page.getByRole('dialog', { name: 'Remember this' }), 'Cancel').click();
      const remembered = await openRemembered(page);
      await inside(remembered);
      await press(remembered, /^Be the critic/).click();
      await inside(remembered);
      await press(remembered, 'Cancel').click();
      await press(remembered, 'Forget everything').click();
      await inside(remembered);
      await press(remembered, 'Not now').click();
      await press(remembered, 'Back').click();
      await aiRow(page, 'Grok').click();
      await remembered.getByText('What goes along with the next question').click();
      await expect(remembered.locator('.goes-along-text')).toBeVisible();
      await inside(remembered);
    }
  });
});

test.describe('From the box to the memory of a real server', () => {
  let server: OwnServer;
  test.beforeAll(async () => {
    server = await startOwnServer();
  });
  test.afterAll(() => server.stop());

  test('a message is remembered, a suggestion gets its yes, and a second device sees both', async ({ page, browser }) => {
    test.setTimeout(120_000);
    await page.goto(server.url);
    await page.getByRole('textbox', { name: 'Message prompt' }).fill(ASKED);
    await press(page, 'Send prompt').click();
    await expect(page.locator('.user-bubble')).toContainText(ASKED);
    await expect(press(page, 'Stop the answer')).toBeHidden({ timeout: 60_000 });

    await press(page, 'More for this message').click();
    await press(page, /^Remember this/).click();
    const dialog = page.getByRole('dialog', { name: 'Remember this' });
    await expect(field(dialog)).toHaveValue(ASKED);
    await field(dialog).fill('We bake bread.');
    await press(dialog, 'Remember').click();
    await expect(dialog).toBeHidden();
    // Offered once, with the first line.
    await press(page, 'Turn on').click();
    const { origin, pathname } = new URL(page.url());
    const threadId = pathname.split('/').pop()!;
    const memory = async () => (await (await page.request.get(`${origin}/api/memory`)).json()) as ReturnType<MemoryStore['view']>;
    await expect.poll(async () => (await memory()).suggests).toBe(true);
    expect((await memory()).lines).toMatchObject([{ text: 'We bake bread.', agent: null, cameFrom: 'message', threadId }]);

    // What an answer brings: the app writes down that this sentence waits.
    const { runs, messages } = (await (await page.request.get(`${origin}/api/threads/${threadId}`)).json()) as ThreadDetailResponse;
    const db = new DbClient(path.join(server.dir, 'data', 'ai-collab.db'));
    const question = messages.find(({ role }) => role === 'user')!;
    new MemoryStore(db).addSuggestion({ runId: runs[0]!.id, threadId, messageId: question.id, agent: null, text: SENTENCE });
    db.close();

    const other = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    try {
      const second = await other.newPage();
      await second.goto(page.url());
      await page.reload();
      await expect(card(page)).toContainText(`“${SENTENCE}”`);
      await press(card(second), 'Remember').click();
      await expect(card(second)).toHaveCount(0);
      // The first one hears of it by itself.
      await expect(card(page)).toHaveCount(0);
      const remembered = await openRemembered(page);
      await expect(remembered.locator('.memory-line')).toHaveCount(2);
      await expect(remembered).toContainText(SENTENCE);
      expect((await memory()).waiting).toEqual([]);
    } finally {
      await other.close();
    }
  });
});
