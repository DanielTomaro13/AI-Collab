import { expect, test, type Locator, type Page } from '@playwright/test';
import type { GoesAlong, MemoryView } from '../../src/shared/memory.js';
import { STUDY } from '../linked-harness.js';
import { aiRow, aisSheet, misfits, openAi, openAis } from './ais.js';
import { aisAre, NOBODY_SET_UP } from './fakes-ais.js';
import { startLinkedMac } from './linked-mac.js';
import { openList } from './list.js';
import { startOwnServer, type OwnServer } from './servers.js';

/**
 * From a question to the next one, with the agents that stand in for the real ones: an AI points at a sentence, the
 * owner decides, and from then on the sentence goes along or is not asked again.
 */

const EUROS = 'Please remember that our prices are in euros.';
const MONDAYS = 'Please remember that we close on Mondays.';
const CAKES = 'Please remember that Anna bakes the cakes.';
const press = (page: Page | Locator, name: string | RegExp): Locator => page.getByRole('button', { name, exact: typeof name === 'string' });
const card = (page: Page): Locator => page.locator('main .suggestion');
const toast = (page: Page, text: string): Locator => page.locator('.toast-item').filter({ hasText: text });

let server: OwnServer;
test.afterEach(() => server.stop());

/** The app with suggestions switched on by hand, and nothing asked yet. */
async function open(page: Page, start: () => Promise<OwnServer> = startOwnServer) {
  server = await start();
  const memory = async () => (await (await page.request.get(`${server.url}/api/memory`)).json()) as MemoryView;
  const footers = page.locator('main .message-card-footer');
  /** Asks one AI, and comes back when its answer is there. */
  const ask = async (text: string) => {
    const before = await footers.count();
    await page.getByRole('textbox', { name: 'Message prompt' }).fill(text);
    await press(page, 'Send prompt').click();
    await expect(footers).toHaveCount(before + 1, { timeout: 60_000 });
    await expect(press(page, 'Stop the answer')).toBeHidden();
  };
  /** What an AI is told with the next question here, as its page shows it. */
  const goesAlong = async (agent: string) => {
    const threadId = new URL(page.url()).pathname.split('/').pop()!;
    const answer = await page.request.get(`${server.url}/api/memory/goes-along?agent=${agent}&threadId=${threadId}`);
    return ((await answer.json()) as GoesAlong).parts.map(({ text }) => text).join('\n');
  };

  await page.goto(server.url);
  await openAis(page);
  await aiRow(page, 'Remembered').click();
  await aisSheet(page).getByRole('switch', { name: /^Suggest things to remember/ }).click();
  await expect.poll(async () => (await memory()).suggests).toBe(true);
  await press(aisSheet(page), 'Close').click();
  return { memory, ask, goesAlong };
}

test('a sentence is suggested after the answer, and after a yes it goes along with the next question', async ({ page }) => {
  test.setTimeout(120_000);
  const { memory, ask, goesAlong } = await open(page);

  // Everything that is on screen while the answer comes, so that the block is not missed when it is there for a moment.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __seen: string[] }).__seen = seen;
    const look = () => seen.push(document.querySelector('main')?.textContent ?? '');
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await ask(`What should our bread cost next year? ${EUROS}`);
  await expect(card(page)).toContainText(`“${EUROS}”`);
  const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.filter((text) => text.includes('ai-collab-remember') || text.includes('"words"'))).toEqual([]);

  await press(card(page), 'Remember').click();
  await expect(card(page)).toHaveCount(0);
  expect((await memory()).lines).toMatchObject([{ text: EUROS, cameFrom: 'suggested' }]);
  expect(await goesAlong('claude')).toContain(EUROS);

  // The same sentence is not suggested a second time.
  await ask(`And the rolls? ${EUROS}`);
  await expect(card(page)).toHaveCount(0);
  expect((await memory()).waiting).toEqual([]);
});

test('other words, a no and a delete count at once, and each can be taken back', async ({ page }) => {
  test.setTimeout(120_000);
  const { memory, ask, goesAlong } = await open(page);

  await ask(`What do we put on the door? ${MONDAYS}`);
  await press(card(page), 'Change').click();
  await card(page).getByRole('textbox').fill('We are closed on Mondays.');
  await card(page).getByRole('radio', { name: 'Only Claude' }).check();
  await press(card(page), 'Remember').click();
  await expect(card(page)).toHaveCount(0);
  expect(await goesAlong('claude')).toContain('- For you alone: We are closed on Mondays.');
  expect(await goesAlong('grok')).toBe('');

  await ask(`Who bakes on Friday? ${CAKES}`);
  await press(card(page), 'No').click();
  await expect(card(page)).toHaveCount(0);
  await toast(page, 'It will not ask for this again.').getByRole('button', { name: 'Undo' }).click();
  await expect(card(page)).toContainText(CAKES);
  await press(card(page), 'No').click();
  await ask(`And on Saturday? ${CAKES}`);
  await expect(card(page)).toHaveCount(0);

  await openAis(page);
  const claude = await openAi(page, 'Claude');
  await claude.locator('summary', { hasText: 'What goes along with the next question' }).click();
  const shown = claude.locator('.goes-along-text');
  await expect(shown).toContainText('- For you alone: We are closed on Mondays.');
  await claude.getByRole('button', { name: /^We are closed on Mondays/ }).click();
  await press(claude, 'Delete').click();
  await expect(shown).toHaveCount(0);
  expect((await memory()).lines).toEqual([]);
  expect(await goesAlong('claude')).toBe('');
  await toast(page, 'Deleted.').getByRole('button', { name: 'Undo' }).click();
  await expect(shown).toContainText('We are closed on Mondays.');
});

test('what waits goes with its conversation, and the number on the button too', async ({ page }) => {
  test.setTimeout(120_000);
  const { memory, ask } = await open(page);
  await ask(`What should our bread cost next year? ${EUROS}`);
  await expect(card(page)).toBeVisible();

  const list = await openList(page);
  const button = list.getByRole('button', { name: /^Your AIs/ });
  await expect(button).toHaveText(/1 thing to remember waits for you/);
  await list.getByRole('button', { name: 'Delete conversation' }).click();
  await expect.poll(async () => (await memory()).waiting, { timeout: 15_000 }).toEqual([]);
  await expect(button).toHaveText('Your AIs');
});

test('with only an AI of your own the way is the same', async ({ page }) => {
  test.setTimeout(120_000);
  await aisAre(page, NOBODY_SET_UP);
  const { memory, ask, goesAlong } = await open(page, () => startLinkedMac([STUDY]));

  await ask(`@study What do we put on the door? ${MONDAYS}`);
  await expect(page.locator('main .agent-name-tag')).toHaveText('Study');
  await press(card(page), 'Remember').click();
  await expect(card(page)).toHaveCount(0);
  expect((await memory()).lines).toMatchObject([{ text: MONDAYS, agent: null }]);
  expect(await goesAlong(STUDY.id!)).toContain(MONDAYS);

  await openAis(page);
  await expect(aisSheet(page).locator('.ai-row .agent-mark')).toHaveCount(1);
  const study = await openAi(page, 'Study');
  await expect(study.locator('.ai-job')).toHaveCount(1);
  await expect(press(study, /1 thing/)).toBeVisible();
  expect(await misfits(page)).toEqual([]);
});
