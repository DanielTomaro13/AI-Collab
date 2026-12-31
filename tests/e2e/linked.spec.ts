import { expect, test as plain, type Locator, type Page } from '@playwright/test';
import { aiRow, aisSheet, openAi, openAis } from './ais.js';
import { RUN_ID, emit, fakeMessage, fakeRun, fakeThread, openFake, teamConversation } from './fakes.js';
import { LONG, LOOKALIKE, linkedAre, startLinkedMac, test } from './linked-mac.js';
import { onlyHere } from './list.js';
import { expectSavedOnDevice } from './saved.js';
import type { LinkedView } from '../../src/shared/linked.js';
import { startProxy } from './servers.js';
import { fakeWorkApi, fakeWorkload, stepAt } from './work-fakes.js';

const SIZES = [
  { width: 390, height: 844 },
  { width: 360, height: 640 },
  { width: 1280, height: 800 },
];

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const send = (page: Page) => page.getByRole('button', { name: 'Send prompt' });
const dialog = (page: Page) => page.locator('dialog[open]');
const chip = (page: Page, name: string) => page.locator('.agent-picker-row .agent-chip', { hasText: name });
const before = (page: Page) => page.locator('.before-sending');

async function chooseMode(page: Page, name: RegExp): Promise<void> {
  await page.locator('.mode-pill-btn').click();
  await dialog(page).getByRole('button', { name }).first().click();
}

const done = (page: Page) => dialog(page).getByRole('button', { name: 'Done' }).click();

async function choose(page: Page, name: string): Promise<void> {
  await chooseMode(page, /^Single Model/);
  await dialog(page).locator('.option-card.with-mark', { hasText: name }).click();
  await done(page);
}

async function expectNothingCutOff(page: Page, controls: Locator): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  const { width } = page.viewportSize()!;
  for (const box of await controls.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))) {
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(width);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
}

plain('while nothing is linked there is one quiet line under Your AIs, and nothing else', async ({ page }) => {
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  await chooseMode(page, /^Ask Selected/);
  await done(page);
  await expect(page.locator('.agent-chip')).toHaveCount(4);
  await expect(before(page)).toHaveCount(0);
  const ais = await openAis(page);
  await expect(ais.locator('.ai-row .agent-mark')).toHaveCount(4);
  const row = ais.locator('summary', { hasText: 'Add an AI' });
  await expect(ais.getByText('npm run ais')).toBeHidden();
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await row.click();
  await expect(ais.getByText('Ollama, LM Studio, DeepSeek, Qwen or Hugging Face')).toBeVisible();
  await expect(ais.getByText('npm run ais')).toBeVisible();
  await expect(ais.getByRole('button', { name: 'Copy npm run ais' })).toBeVisible();
});

for (const size of SIZES) {
  test.describe(`${size.width} by ${size.height}`, () => {
    test.use({ viewport: size });

    test('the linked ones stand after the four, each with its place, and all of it can be reached', async ({ page }) => {
      await page.goto('/');
      await chooseMode(page, /^Ask Selected/);
      await done(page);
      const names = page.locator('.agent-picker-row .agent-chip');
      await expect(names).toHaveText([
        'Antigravity',
        'Claude',
        'Grok',
        'ChatGPT',
        /Study.*this Mac/,
        /Garage.*your computer/,
        /Cloud Example.*costs money/,
        /Qwen3-Coder-Next-80B-FP8.*this Mac/,
        /مكتبة البيت.*your computer/,
        /laude \(linked\).*costs money/,
      ]);
      await expectNothingCutOff(page, names);
      // The message box stays where it can be reached, however many there are.
      const box = (await composer(page).boundingBox())!;
      expect(box.y + box.height).toBeLessThan(size.height);
      await expect(send(page)).toBeInViewport();
    });

    test('before a message goes to a company, the place and the money stand above the box', async ({ page }) => {
      await page.goto('/');
      await choose(page, 'Cloud Example');
      await expect(before(page)).toHaveText('Goes to Cloud Example (api.example.com) and costs money.');
      await expect(before(page)).toBeInViewport();
      await expect(page.locator('.picker-hint')).toHaveText('No web search with Cloud Example.');
      await composer(page).fill(onlyHere('Where does this go?'));
      await send(page).click();
      const card = page.locator('.message-card');
      await expect(card.locator('.agent-name-tag')).toHaveText('Cloud Example');
      await expect(card.locator('.message-card-footer')).toContainText('Cloud Example');
      await expect(card.locator('.message-card-footer')).toContainText('cloud-fast');
      await expectNothingCutOff(page, page.locator('.agent-chip.linked'));
    });

    test('Your AIs say of each where it is, how it is and what it costs', async ({ page }) => {
      await page.goto('/');
      const ais = await openAis(page);
      await expect(ais.locator('.ai-row .agent-mark')).toHaveCount(10);
      await expect(aiRow(page, 'Study')).toContainText('Ready');
      await expect(aiRow(page, 'Study')).toContainText('This Mac, costs nothing');
      await expect(aiRow(page, 'Garage')).toContainText('Your computer, costs nothing');
      await expectNothingCutOff(page, ais.locator('.ai-row'));
      for (const [name, where, cost] of [
        ['Study', 'On this Mac', 'Costs nothing'],
        ['Garage', 'On another computer of yours (mini.local)', 'Costs nothing'],
        ['Cloud Example', 'Cloud Example (api.example.com)', 'A usual answer costs about 0.4 cents'],
      ] as const) {
        await openAi(page, name);
        const now = ais.getByRole('region', { name: 'Can it answer now' });
        await expect(now).toContainText(where);
        await expect(now).toContainText(cost);
        const toAsk = now.getByRole('switch', { name: `Ask ${name}` });
        await expect(toAsk).toBeChecked();
        await expectNothingCutOff(page, now.getByRole('switch').or(now.getByRole('button')));
        await ais.getByRole('button', { name: 'Back' }).click();
      }
    });
  });
}

test('two on one computer take turns, and a slow one says how long it needs', async ({ page }) => {
  await page.goto('/');
  await choose(page, LONG.name!);
  await expect(before(page)).toHaveText(/^A long answer takes about \d+ minutes on this Mac\.$/);
  await linkedAre(page, { study: {}, 'qwen3-coder-next-80b': { speed: null } });
  await page.reload();
  await choose(page, 'Study');
  await chooseMode(page, /^Ask Selected/);
  await done(page);
  // It stays chosen when others come along.
  await expect(chip(page, 'Study')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.agent-chip[aria-pressed="true"]')).toHaveCount(4);
  await page.locator('.agent-chip[aria-pressed="true"]:not(.linked)').first().click();
  await chip(page, LONG.name!).click();
  await expect(before(page)).toHaveText(`Study and ${LONG.name} share a computer and take turns.`);
});

test('four at most answer one question', async ({ page }) => {
  await page.goto('/');
  await chooseMode(page, /^Ask Selected/);
  await done(page);
  const isFull = page.getByText('4 agents at most. Take one out to choose another.');
  for (const name of ['Antigravity', 'Grok', 'ChatGPT', 'Study', 'Garage']) {
    if (await isFull.isVisible()) break;
    if ((await chip(page, name).getAttribute('aria-pressed')) === 'false') await chip(page, name).click();
  }
  await expect(isFull).toBeVisible();
  await expect(page.locator('.agent-chip[aria-pressed="true"]')).toHaveCount(4);
  await expect(page.locator('.agent-chip[aria-pressed="false"]:enabled')).toHaveCount(0);
  await page.locator('.agent-chip[aria-pressed="true"]').first().click();
  await expect(isFull).toHaveCount(0);
  await expect(chip(page, 'Cloud Example')).toBeEnabled();
});

test('a name that looks like one of the four is never shown without a word more', async ({ page }) => {
  await page.goto('/');
  await choose(page, 'laude (linked)');
  await expect(composer(page)).toHaveAttribute('placeholder', `Ask ${LOOKALIKE.name} (linked)…`);
  await composer(page).fill(onlyHere('Who are you?'));
  await send(page).click();
  await expect(page.locator('.message-card .agent-name-tag')).toHaveText(`${LOOKALIKE.name} (linked)`);
  await expect(page.locator('.message-card .agent-mark')).toHaveText('\u0421l');
});

test('while a linked AI answers, it says what takes so long', async ({ page }) => {
  const linked = { place: 'this-mac', placeName: 'Ollama', model: 'small:8b', name: 'Study', short: 'study', host: 'h1' };
  const answer = fakeMessage({
    id: 'slow',
    agentId: 'own:study00001',
    transportMode: 'linked',
    status: 'streaming',
    queuedAt: Date.now(),
    createdAt: Date.now(),
  });
  const run = fakeRun({
    mode: 'parallel',
    selectedAgents: ['own:study00001'],
    configSnapshot: { linked: { 'own:study00001': linked } },
  });
  await openFake(
    page,
    teamConversation({
      thread: fakeThread({ defaultMode: 'parallel', defaultAgents: ['own:study00001'] }),
      runs: [run],
      messages: [...teamConversation().messages, answer],
    }),
  );
  const card = page.locator('.message-card');
  const now = card.locator('.streaming-indicator');
  await expect(now).toHaveText('Waits for its turn');
  await emit(page, 'message.place', { messageId: 'slow', gotPlaceAt: Date.now() });
  await emit(page, 'message.stage', { messageId: 'slow', stage: 'loading' });
  await expect(now).toHaveText('Loading the model. This can take some minutes.');
  await emit(page, 'message.stage', { messageId: 'slow', stage: 'reading' });
  await expect(now).toHaveText('Reading your question.');
  await emit(page, 'message.stage', { messageId: 'slow', missed: ['older'] });
  await emit(page, 'message.delta', { messageId: 'slow', delta: 'Here it is.' });
  await expect(now).toHaveText('Writing…');
  await emit(page, 'message.done', {
    message: { ...answer, status: 'completed', content: 'Here it is.', gotPlaceAt: Date.now() },
  });
  await emit(page, 'run.completed', { run: { ...run, status: 'completed', finishedAt: Date.now() } });
  await expect(card).toContainText('Study saw only the last part of this conversation.');
  await expect(card.locator('.message-card-footer')).toContainText('this Mac');
  await expect(card.locator('.message-card-footer')).toContainText('small:8b');
});

test('what to type on the Mac is set apart, and does not stand between signs', async ({ page }) => {
  await page.goto('/');
  await choose(page, 'Study');
  await page.route('**/api/threads/*/runs', (route) =>
    route.fulfill({
      status: 422,
      json: { error: { code: 'AI_NOT_LINKED', message: 'Study is not linked any more.', actionHint: 'Link it again on your Mac with `npm run ais`.' } },
    }),
  );
  await composer(page).fill('Is it still `there?');
  await send(page).click();
  const said = page.locator('.toast-item').filter({ hasText: 'Study is not linked any more.' });
  await expect(said).toHaveText('Study is not linked any more. — Link it again on your Mac with npm run ais.');
  await expect(said.locator('code')).toHaveText('npm run ais');
  await expect(composer(page)).toHaveValue('Is it still `there?');
});

test('when the Mac asks first, nothing goes to the company before the yes', async ({ page }) => {
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  const sent: Array<{ shownCompanies?: string[] }> = [];
  await page.route('**/api/threads/*/runs', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent.push(route.request().postDataJSON() as { shownCompanies?: string[] });
    if (sent.length > 1) return route.fallback();
    return route.fulfill({
      status: 409,
      json: {
        error: {
          code: 'AI_ASK_FIRST',
          message: 'Ask Cloud Example? It costs money.',
          companies: ['own:cloud00001'],
        },
      },
    });
  });
  const text = onlyHere('Is this fine?');
  await composer(page).fill(text);
  await send(page).click();
  const question = page.locator('.ask-instead');
  await expect(question).toContainText('Ask Cloud Example? It costs money.');
  await expect(question).toContainText('Goes to Cloud Example (api.example.com)');
  await expect(composer(page)).toHaveValue(text);
  await expect(page.locator('.message-card')).toHaveCount(0);
  // It is a question about Auto. Whoever chooses somebody has answered it.
  await choose(page, 'Study');
  await expect(question).toHaveCount(0);
  await chooseMode(page, /^Auto/);
  await done(page);
  await question.getByRole('button', { name: 'Ask Cloud Example' }).click();
  await expect(page.locator('.message-card').first()).toBeVisible();
  expect(sent[0]!.shownCompanies).not.toContain('own:cloud00001');
  expect(sent[1]!.shownCompanies).toContain('own:cloud00001');
});

test('with a company alone Auto asks nobody, and says who can be chosen', async ({ page }) => {
  await linkedAre(page, { 'cloud-example': { byItself: false } }, false);
  await page.goto('/');
  await composer(page).fill('Hello');
  const stop = page.locator('.ask-instead');
  await expect(stop).toContainText(
    'Cloud Example may cost money, so Auto does not ask it by itself. Choose it yourself, or allow it on your Mac.',
  );
  await expect(send(page)).toBeDisabled();
  await stop.getByRole('button', { name: 'Choose Cloud Example' }).click();
  await expect(stop).toHaveCount(0);
  await expect(send(page)).toBeEnabled();
  await expect(before(page)).toHaveText('Goes to Cloud Example (api.example.com) and costs money.');
});

test('a name in the first message is enough when nobody was chosen yet', async ({ page }) => {
  await linkedAre(page, { study: { byItself: false } }, false);
  await page.goto('/');
  await chooseMode(page, /^Work Together/);
  await done(page);
  await expect(page.locator('.ask-instead')).toContainText('Choose who should answer.');
  await composer(page).fill(onlyHere('@study How are you?'));
  await send(page).click();
  await expect(page.locator('.message-card .agent-name-tag')).toHaveText('Study');
});

for (const text of ['100%', '150%']) {
  const name = 'W'.repeat(24);
  const fits = async (page: Page, ...places: string[]) => {
    const { width } = page.viewportSize()!;
    for (const place of places) {
      const named = page.locator(place).filter({ hasText: name });
      await expect(named.first(), place).toBeVisible();
      for (const right of await named.evaluateAll((all) =>
        all.map((el) => {
          // The words themselves, which can run out of a box that is narrow enough.
          const words = document.createRange();
          words.selectNodeContents(el);
          return Math.max(words.getBoundingClientRect().right, el.getBoundingClientRect().right);
        }),
      )) {
        expect(right, place).toBeLessThanOrEqual(width - 8);
      }
    }
  };
  const onSmallPhone = async (page: Page, theFour: boolean) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.addInitScript((size) => {
      document.addEventListener('DOMContentLoaded', () => (document.documentElement.style.fontSize = size));
    }, text);
    await linkedAre(page, { 'cloud-example': { name, placeName: `${name} (api.example.com)`, byItself: false } }, theFour);
  };

  test(`a long name without a space breaks inside of its line, with the text at ${text}`, async ({ page }) => {
    await onSmallPhone(page, false);
    await page.goto('/');
    await fits(page, '.ask-instead > span', '.ask-instead button');
    const ais = await openAis(page);
    await fits(page, 'dialog[open] .ai-row-head > *', 'dialog[open] .option-card-desc');
    await aiRow(page, name).click();
    await expect(ais.getByRole('heading', { name, level: 2 })).toBeVisible();
    await fits(page, 'dialog[open] .sheet-title', 'dialog[open] .sheet-body:not([hidden]) .option-card-title');
  });

  test(`also in "How they got there", with the text at ${text}`, async ({ page }) => {
    await onSmallPhone(page, true);
    const id = 'own:cloud00001' as const;
    const at = Date.now() - 40_000;
    const round = (roundId: string, roundIndex: number, roundKind: 'independent' | 'critique', labels: unknown = null) => ({
      id: roundId, runId: RUN_ID, roundIndex, roundKind, labelMapJson: labels ? JSON.stringify(labels) : null,
      status: 'completed' as const, startedAt: at, finishedAt: at + 20_000,
    });
    const verdict = JSON.stringify({ consensus: 'majority', tl_dr: 'Start small.', dissent: { agent: 'proposal_A', summary: 'Too early.' } });
    await openFake(
      page,
      teamConversation({
        runs: [
          fakeRun({
            mode: 'council', status: 'completed', selectedAgents: ['claude', id], currentRound: 2, finishedAt: at + 30_000,
            configSnapshot: { linked: { [id]: { name, short: 'cloud-example', place: 'company', placeName: name, model: 'cloud-fast' } } },
          }),
        ],
        rounds: [round('r1', 1, 'independent'), round('r2', 2, 'critique', { claude: { proposal_A: id }, [id]: { proposal_A: 'claude' } })],
        messages: [
          ...teamConversation().messages,
          stepAt('d1', 'claude', 40, 10, { roundId: 'r1', content: 'First draft.' }),
          stepAt('d2', id, 40, 12, { roundId: 'r1', transportMode: 'linked', content: 'Second draft.' }),
          stepAt('c1', 'claude', 25, 5, { kind: 'critique', roundId: 'r2', content: 'proposal_A forgets the budget.' }),
          stepAt('c2', id, 25, 5, { kind: 'critique', roundId: 'r2', transportMode: 'linked', content: 'proposal_A is fine.' }),
          stepAt('s', 'claude', 15, 5, { kind: 'synthesis', content: 'The final answer.', parsedVerdictJson: verdict }),
        ],
      }),
    );
    await page.getByRole('button', { name: /How they got there/ }).click();
    await expect(page.getByText(`${name} forgets the budget.`)).toBeVisible();
    await fits(page, '.message-card .agent-name-tag', '.role-pill', '.team-agent-row', '.work-amount-head');
    expect(await page.evaluate(() => document.querySelector('main')!.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });

  test(`also in "Who does what", with the text at ${text}`, async ({ page }) => {
    await onSmallPhone(page, true);
    const id = 'own:cloud00001' as const;
    const of = (daysAgo: number) => ({ day: new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10), workingMs: { claude: 600_000, [id]: 1_200_000 } });
    const did = { steps: 3, failed: 0, words: 900, inputTokens: 0, outputTokens: 0, toolUses: 0, byKind: { answer: { steps: 3, workingMs: 600_000 } } };
    await fakeWorkApi(page, () => ({
      ...fakeWorkload(7),
      agents: [{ ...did, agentId: 'claude', workingMs: 600_000 }, { ...did, agentId: id, workingMs: 1_200_000 }],
      days: [6, 5, 4, 3, 2, 1, 0].map(of),
    }));
    await openFake(page, teamConversation());
    await page.getByRole('button', { name: /^Who does what/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Who does what' });
    await expect(sheet.locator('.work-legend')).toBeVisible();
    await fits(page, 'dialog[open] .work-legend li', 'dialog[open] .agent-name-tag');
    await sheet.getByText('Days as a table').click();
    await fits(page, 'dialog[open] .work-readout', 'dialog[open] .work-sentence', 'dialog[open] .work-share-list .ai-door');
    expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });

  test(`also in the list of who does a scheduled task, with the text at ${text}`, async ({ page }) => {
    await onSmallPhone(page, true);
    await page.goto('/');
    await page.getByRole('button', { name: 'Open conversations' }).click();
    await page.getByRole('button', { name: 'Library' }).first().click();
    await dialog(page).getByRole('button', { name: /Make your own/ }).click();
    await dialog(page).getByRole('button', { name: /A scheduled task/ }).click();
    await fits(page, 'dialog[open] .schedule-who bdi', 'dialog[open] .schedule-who .pill-btn', 'dialog[open] .option-card-desc');
  });
}

test('one that needs a new key cannot be chosen, one that sleeps can', async ({ page }) => {
  await linkedAre(page, { study: { state: 'away' }, 'cloud-example': { state: 'key' } });
  await page.goto('/');
  await chooseMode(page, /^Single Model/);
  const card = (name: string) => dialog(page).locator('.option-card.with-mark', { hasText: name });
  await expect(card('Cloud Example')).toBeDisabled();
  await expect(card('Cloud Example')).toContainText('needs a new key');
  await expect(card('Study')).toBeEnabled();
  await expect(card('Study')).toContainText('Does not answer right now');
});

test('without credit it says once what to do, and "Check again" brings it back like "Try again"', async ({ page }) => {
  const now: Record<string, Partial<LinkedView>> = { 'cloud-example': { state: 'no_credit' }, garage: { state: 'off' } };
  const asked: string[] = [];
  await page.route('**/api/providers/*/reset', async (route) => {
    asked.push(decodeURIComponent(new URL(route.request().url()).pathname));
    now['cloud-example'] = {};
    await route.fallback();
  });
  await linkedAre(page, now, false);
  await page.goto('/');
  const warning = page.locator('.composer-provider-warning');
  await expect(warning).toContainText('No agent is ready.');
  await expect(warning).toContainText('Cloud Example: top up your account there.');
  expect((await warning.innerText()).match(/top up/gi)).toHaveLength(1);
  const ais = await openAis(page);
  await expect(aiRow(page, 'Cloud Example')).toContainText('No credit');
  await openAi(page, 'Cloud Example');
  const state = ais.getByRole('region', { name: 'Can it answer now' });
  await expect(state).toContainText('Has no credit left');
  await ais.getByRole('button', { name: 'Check again' }).click();
  await expect(state).not.toContainText('Has no credit left');
  expect(asked).toEqual(['/api/providers/own:cloud00001/reset']);
  await ais.getByRole('button', { name: 'Close' }).click();
  await expect(warning).toHaveCount(0);
});

test('scheduled tasks are not given to a company', async ({ page }) => {
  await page.goto('/');
  if (page.viewportSize()!.width < 900) await page.getByRole('button', { name: 'Open conversations' }).click();
  await page.getByRole('button', { name: 'Library' }).first().click();
  await dialog(page).getByRole('button', { name: /Make your own/ }).click();
  await dialog(page).getByRole('button', { name: /A scheduled task/ }).click();
  const who = (name: string) => dialog(page).getByRole('button', { name, exact: true });
  await expect(who('Study')).toBeEnabled();
  await expect(who('Cloud Example')).toBeDisabled();
  await expect(who('Garage')).toBeDisabled();
  await expect(dialog(page)).toContainText('may cost money, so they cannot do scheduled tasks.');
});

test('what was changed on the Mac while the app was open is there as soon as somebody looks', async ({ page }) => {
  await linkedAre(page, { garage: {} });
  await page.goto('/');
  await chooseMode(page, /^Ask Selected/);
  await done(page);
  await expect(chip(page, 'Garage')).toBeVisible();
  await expect(chip(page, 'Study')).toHaveCount(0);
  // Study was linked, and the other one switched off. The app stayed on screen all the time.
  await linkedAre(page, { study: {}, garage: { isOn: false, state: 'off' } });
  await page.locator('.mode-pill-btn').click();
  await done(page);
  await expect(chip(page, 'Study')).toBeVisible();
  await expect(chip(page, 'Garage')).toHaveCount(0);
  await linkedAre(page, { study: { isOn: false, state: 'off' }, garage: {} });
  await openAis(page);
  await expect(aiRow(page, 'Study')).toContainText('Off');
  await expect(aiRow(page, 'Garage')).toContainText('Ready');
  await openAi(page, 'Study');
  await expect(aisSheet(page).getByRole('switch', { name: 'Ask Study' })).not.toBeChecked();
});

test('one that is switched off here is not offered any more, and comes back', async ({ page }) => {
  const mac = await startLinkedMac();
  try {
    await page.goto(mac.url);
    const ais = await openAis(page);
    await openAi(page, 'Garage');
    const garage = ais.getByRole('switch', { name: 'Ask Garage' });
    await expect(garage).toBeChecked();
    await garage.click();
    await expect(garage).not.toBeChecked();
    await expect(ais.getByRole('region', { name: 'Can it answer now' })).toContainText('Switched off');
    await page.reload();
    await chooseMode(page, /^Ask Selected/);
    await done(page);
    await expect(chip(page, 'Study')).toBeVisible();
    await expect(chip(page, 'Garage')).toHaveCount(0);
    // From the list, without going to its page first.
    await openAis(page);
    await ais.getByRole('button', { name: 'Switch on Garage' }).click();
    await expect(ais.getByRole('button', { name: 'Switch on Garage' })).toHaveCount(0);
    await openAi(page, 'Garage');
    await expect(garage).toBeChecked();
  } finally {
    await mac.stop();
  }
});

test.describe('without the Mac', () => {
  test.use({ serviceWorkers: 'allow' });

  test('an answer keeps the name of the AI that wrote it', async ({ page, mac }) => {
    const proxy = await startProxy(mac.url);
    try {
      await page.goto(proxy.url);
      await page.evaluate(async () => void (await navigator.serviceWorker.ready));
      await page.reload();
      await choose(page, 'Study');
      await composer(page).fill(onlyHere('For the train'));
      await send(page).click();
      await expect(page.locator('.message-card-footer')).toBeVisible();
      await expectSavedOnDevice(page);
      proxy.instead = () => 'hang';
      await page.reload({ waitUntil: 'commit' });
      await expect(page.locator('.user-bubble')).toContainText('For the train', { timeout: 10_000 });
      await expect(page.locator('.message-card .agent-name-tag')).toHaveText('Study');
      await expect(page.locator('body')).not.toContainText('own:');
    } finally {
      await proxy.stop();
    }
  });
});
