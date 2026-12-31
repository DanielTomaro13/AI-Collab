import { expect, test, type Page } from '@playwright/test';
import type { ProviderHealth } from '../../src/shared/types.js';
import type { WorkloadOverview } from '../../src/shared/workload.js';
import { aiRow, aisSheet, misfits, openAi, openAis } from './ais.js';
import { FakeConnections, fakeConnection } from './connection-fakes.js';
import { NOBODY_SET_UP, NOT_SET_UP, SIGNED_OUT, aisAre, atItsLimit, fakeJobsApi } from './fakes-ais.js';
import { someMemory } from './fakes-memory.js';
import { fakeRun, openFake, teamConversation } from './fakes.js';
import { openList } from './list.js';
import { USAGE, fakeWorkApi, fakeWorkload, stepAt, teamDone, text } from './work-fakes.js';

declare global {
  interface Window {
    __violations: string[];
  }
}

const SUBSCRIPTION: Partial<ProviderHealth> = {
  transport: 'cli-oneshot',
  capabilities: { supportsImages: false, supportsJsonSchema: true, models: { fast: 'claude-haiku-4-5', deep: 'claude-opus-5' } },
};

/** A team is through, with everything the sheet can show about its AIs. */
async function open(page: Page, conversation = teamDone(), atWork: WorkloadOverview['now'] = []) {
  await page.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      // The schema library looks whether it may compile code, and goes on without.
      if (e.blockedURI !== 'eval') window.__violations.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  await aisAre(page, { claude: SUBSCRIPTION, grok: { ...SUBSCRIPTION, ...SIGNED_OUT }, antigravity: atItsLimit() });
  await fakeWorkApi(page, (query) => fakeWorkload(Number(query.get('days') ?? 7), { now: atWork }));
  const jobs = await fakeJobsApi(page);
  const memory = someMemory(conversation);
  await memory.serve(page);
  const connections = new FakeConnections({ connections: [fakeConnection(), fakeConnection({ id: 'c-mail', name: 'Letters', agents: ['claude'] })] });
  await connections.serve(page);
  await openFake(page, conversation, USAGE);
  return { jobs, memory, connections };
}

const back = (page: Page) => aisSheet(page).getByRole('button', { name: 'Back' });

test('three doors lead to it: the list, the settings and the name above an answer', async ({ page }) => {
  const { memory } = await open(page);
  memory.suggest('Prices are always in pounds.');
  await memory.tell(page);

  const list = await openList(page);
  await list.getByRole('button', { name: /^Your AIs/ }).click();
  await expect(aisSheet(page)).toBeVisible();
  await expect(list).toHaveCount(0);
  await expect(aiRow(page, 'Remembered')).toContainText('1 thing to remember waits for you');
  await aisSheet(page).getByRole('button', { name: 'Close' }).click();
  await expect(aisSheet(page)).toHaveCount(0);

  await openAis(page);
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await page.goBack();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('the name above an answer has room for a finger, and its line is no taller for it', async ({ page }) => {
  await open(page, teamConversation({ runs: [fakeRun({ mode: 'parallel', status: 'completed', finishedAt: Date.now() })], messages: [...teamConversation().messages, stepAt('one', 'grok', 60, 20, { content: text(40) })] }));
  const name = page.locator('.message-card .ai-door', { hasText: 'Grok' });
  await expect(name).toBeVisible();
  await name.scrollIntoViewIfNeeded();
  const { hit, line } = await name.evaluate((door) => {
    const box = door.getBoundingClientRect();
    const at = (y: number) => door.contains(document.elementFromPoint(box.x + box.width / 2, y));
    return { hit: [at(box.top + 1), at(box.bottom - 1), box.height], line: door.parentElement!.getBoundingClientRect().height };
  });
  expect(hit).toEqual([true, true, 44]);
  expect(line).toBeLessThan(44);
  await name.click();
  await expect(aisSheet(page).getByRole('heading', { name: 'Grok', level: 2 })).toBeVisible();
  // The list lies behind it, and behind that the answer, where it was.
  await page.goBack();
  await expect(aisSheet(page).getByRole('heading', { name: 'Your AIs', level: 2 })).toBeVisible();
  await page.goBack();
  await expect(aisSheet(page)).toHaveCount(0);
  await expect(name).toBeInViewport();
});

test('the names in "What each agent gets" and of who may use a connection lead there as well', async ({ page }) => {
  await open(page);
  const title = aisSheet(page).getByRole('heading', { level: 2 });
  const access = page.getByRole('dialog', { name: 'What agents can use here' });
  await page.locator('button.access-chip').click();
  await access.getByRole('region', { name: 'What each agent gets' }).getByRole('button', { name: 'ChatGPT' }).click();
  await expect(title).toHaveText('ChatGPT');
  await page.goBack();
  await page.goBack();
  await expect(aisSheet(page)).toHaveCount(0);
  await expect(access).toBeVisible();
  await access.getByRole('button', { name: 'Done' }).click();

  const list = await openList(page);
  await list.getByRole('button', { name: 'Library' }).click();
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: /^Letters/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Claude', exact: true }).click();
  await expect(title).toHaveText('Claude');
  // Each leads to the other, and never in a circle.
  await aisSheet(page).getByRole('button', { name: 'What each one can do' }).click();
  await expect(aisSheet(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Letters/ })).toBeVisible();
  await page.goBack();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('the sheet is the way from what everybody did to one of them, and back', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: /^Who does what/ }).first().click();
  const work = page.getByRole('dialog', { name: 'Who does what' });
  await work.getByRole('button', { name: 'Your AIs' }).click();
  await openAi(page, 'Claude');
  await aisSheet(page).getByRole('button', { name: 'Who does what' }).click();
  await expect(work).toBeVisible();
});

test('says how each one is, and coming back leads to the place one left', async ({ page }) => {
  // Low enough that the list is longer than the screen.
  await page.setViewportSize({ width: 390, height: 600 });
  const { jobs } = await open(page);
  await openAis(page);
  await expect(aiRow(page, 'Claude')).toContainText('91%');
  await expect(aiRow(page, 'Grok')).toContainText('Log in');
  await expect(aiRow(page, 'Antigravity')).toContainText('Resets ');
  await expect(aiRow(page, 'Remembered')).toContainText('7 things');

  const ais = await openAi(page, 'Claude');
  await expect(ais.locator('.ai-job')).toHaveCount(5);
  await ais.getByRole('button', { name: 'Show 20' }).click();
  await expect(ais.locator('.ai-job')).toHaveCount(20);
  expect(jobs).toEqual(['claude 5', 'claude 20']);
  await expect(ais.locator('.ai-job').nth(5)).toBeFocused();

  await back(page).click();

  // Each page stays where it was while another one lies on it.
  const place = () => ais.locator('.sheet-body:not([hidden])').evaluate((el) => el.scrollTop);
  await aiRow(page, 'Your projects').scrollIntoViewIfNeeded();
  const before = await place();
  expect(before).toBeGreaterThan(20);
  await aiRow(page, 'Remembered').click();
  await expect(ais.getByRole('heading', { name: 'Remembered', level: 2 })).toBeVisible();
  await back(page).click();
  await expect(ais.getByRole('heading', { name: 'Your AIs', level: 2 })).toBeVisible();
  expect(await place()).toBe(before);
  await openAi(page, 'Grok');
  await expect(ais.getByText('npm run grok:login')).toBeVisible();
});

test('what it did leads to the answer itself', async ({ page }) => {
  await open(page);
  await openAis(page);
  const ais = await openAi(page, 'Claude');
  await ais.locator('.ai-job').first().click();
  await expect(aisSheet(page)).toHaveCount(0);
  await expect(page.getByText('Week by week plan').first()).toBeInViewport();
});

test('takes a connection away after a second tap, and leads to all of them', async ({ page }) => {
  const { connections } = await open(page);
  await openAis(page);
  const ais = await openAi(page, 'Claude');
  await ais.getByRole('button', { name: 'Take away: Letters' }).click();
  await expect(ais.getByText('Only your Mac can give it back.')).toBeVisible();
  await page.waitForTimeout(700);
  await ais.getByRole('button', { name: 'Take away', exact: true }).click();
  await expect(page.getByText('Claude cannot use Letters any more.')).toBeVisible();
  expect(connections.lowered).toEqual([{ id: 'c-mail', body: { withoutAgents: ['claude'] } }]);
  await expect(ais.getByRole('button', { name: 'Take away: Letters' })).toHaveCount(0);
  await expect(ais.getByRole('button', { name: 'Take away: Notion' })).toBeVisible();

  await ais.getByRole('button', { name: 'What each one can do' }).click();
  await expect(page.getByRole('heading', { name: 'Saying yes on this device' })).toBeVisible();
  await expect(ais).toHaveCount(0);
});

test('the list says how to begin while nobody is set up', async ({ page }) => {
  await aisAre(page, NOBODY_SET_UP);
  await page.goto('/');
  const ais = await openAis(page);
  await expect(ais.getByText('No AI is set up yet. You do it once, on your Mac.')).toBeVisible();
  await expect(ais.getByText('npm run grok:login')).toBeVisible();
  await expect(ais.locator('.ai-row .agent-mark')).toHaveCount(0);
  expect(await misfits(page)).toEqual([]);
});

test('one of the four that is not set up is only offered at the end', async ({ page }) => {
  await aisAre(page, { codex: NOT_SET_UP });
  await page.goto('/');
  const ais = await openAis(page);
  await expect(ais.locator('.ai-row:has(.agent-mark) .option-card-title')).toHaveText(['Antigravity', 'Claude', 'Grok']);
  await ais.locator('summary', { hasText: 'Add an AI' }).click();
  await expect(ais.locator('.add-an-ai')).toContainText('npm run codex:login');
  await expect(ais.locator('.add-an-ai')).not.toContainText('claude auth login');
  for (const name of ['Antigravity', 'Claude', 'Grok']) {
    await openAi(page, name);
    await expect(ais.locator('.sheet-body:not([hidden])')).not.toContainText('ChatGPT');
    await back(page).click();
  }
  await aiRow(page, 'Remembered').click();
  await ais.getByRole('button', { name: 'Add something' }).click();
  await expect(ais.getByRole('radio')).toHaveCount(4);
  await expect(ais.locator('.sheet-body:not([hidden])')).not.toContainText('ChatGPT');
});

test('the list that leads there has its room too, on a small phone with very large text', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await open(page);
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  const list = await openList(page);
  const { right } = await list.evaluate((el) => el.getBoundingClientRect());
  // Exactly this spelling: conversations of other tests are called "New Conversation".
  for (const name of [/^New conversation$/, /^Library$/, /^Your AIs/]) {
    const button = (await list.getByRole('button', { name }).boundingBox())!;
    expect(button.x + button.width, String(name)).toBeLessThanOrEqual(right);
  }
});

test('a button beside a field in Settings stays beside it', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await open(page);
  await page.getByRole('button', { name: 'Open Settings' }).click();
  await page.getByRole('tab', { name: 'Shortcuts' }).click();
  const field = (await page.getByRole('textbox', { name: 'Name for the new key' }).boundingBox())!;
  const button = (await page.getByRole('button', { name: 'Make a key' }).boundingBox())!;
  expect(button.x).toBeGreaterThan(field.x + field.width);
  expect(button.y).toBe(field.y);
});

const SIZES = [
  { width: 360, height: 640, letters: '200%' },
  { width: 390, height: 844, letters: '100%' },
  { width: 430, height: 932, letters: '100%' },
  { width: 834, height: 1112, letters: '100%' },
  { width: 1280, height: 800, letters: '100%' },
];
for (const { width, height, letters } of SIZES) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`everything has its room at ${width} by ${height} with the text at ${letters}, ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await page.addInitScript((size) => {
        document.addEventListener('DOMContentLoaded', () => (document.documentElement.style.fontSize = size));
      }, letters);
      await open(page);
      const ais = await openAis(page);
      await expect(aiRow(page, 'Remembered')).toContainText('7 things');
      expect(await misfits(page)).toEqual([]);
      const card = (await ais.locator('.sheet-body:not([hidden]) > *').first().boundingBox())!;
      expect(card.width).toBeLessThanOrEqual(641);
      await ais.locator('summary', { hasText: 'Add an AI' }).click();
      expect(await misfits(page)).toEqual([]);
      for (const name of ['Claude', 'Grok']) {
        await openAi(page, name);
        await expect(ais.locator('.ai-job').first()).toBeVisible();
        for (const fold of await ais.locator('summary').all()) if (await fold.isVisible()) await fold.click();
        expect(await misfits(page)).toEqual([]);
        await back(page).click();
      }
      await openAi(page, 'Claude');
      await ais.getByRole('button', { name: 'Take away: Letters' }).click();
      expect(await misfits(page)).toEqual([]);
      expect(await page.evaluate(() => window.__violations)).toEqual([]);
    });
  }
}
