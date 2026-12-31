import { expect, test, type Page } from '@playwright/test';
import type { WorkloadOverview } from '../../src/shared/workload.js';
import { PLAN, RUN_ID, THREAD_ID, emit, emitAll, fakeMessage, fakeRun, fakeThread, fakeWorkItems, openFake, teamConversation, type FakeConversation } from './fakes.js';
import { ALL_READY, USAGE, fakeWorkApi, fakeWorkload, stepAt, teamAtWork, teamDone, teamInLine, text } from './work-fakes.js';

declare global {
  interface Window {
    __violations: string[];
  }
}

/**
 * Styles the content policy blocks end up here. (The schema library looks whether it may compile
 * code and goes on without; that is none of this.)
 */
async function watchPolicy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      if (e.blockedURI !== 'eval') window.__violations.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

async function open(page: Page, conversation: FakeConversation): Promise<void> {
  await watchPolicy(page);
  await page.route('**/api/providers/health**', (route) => route.fulfill({ json: ALL_READY }));
  await openFake(page, conversation, USAGE);
}

async function openWork(page: Page, answer?: (query: URLSearchParams) => WorkloadOverview) {
  await fakeWorkApi(page, answer);
  await page.getByRole('button', { name: /^Who does what/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Who does what' });
  await expect(sheet).toBeVisible();
  return sheet;
}

async function expectNoSideways(page: Page): Promise<void> {
  const wide = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('.sheet-body, .feed-inner, .work-view, .work-screen > *')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className || el.tagName),
  );
  expect(wide).toEqual([]);
}

/** Controls in `scope` that are smaller than a fingertip. */
const smallTargets = (page: Page, scope: string) =>
  page.evaluate(
    (selector) =>
      [...document.querySelectorAll<HTMLElement>(`${selector} button, ${selector} summary`)]
        .filter((el) => el.checkVisibility())
        .map((el) => ({ name: el.textContent, box: el.getBoundingClientRect() }))
        .filter(({ box }) => box.height < 43.5 || box.width < 43.5)
        .map(({ name, box }) => `${name} ${Math.round(box.width)}x${Math.round(box.height)}`),
    scope,
  );

/** Another conversation that can be opened. */
const fakeOtherThread = (page: Page) =>
  page.route('**/api/threads/other-thread', (route) =>
    route.fulfill({ json: { ...teamConversation({ thread: fakeThread({ id: 'other-thread' }) }), latestSeq: 1 } }),
  );

const row = (page: Page, agent: string) => page.locator(`button.team-agent-row[data-agent="${agent}"]`);

test.describe('the time line of a team', () => {
  test('shows one line per agent with a bar for each thing it did', async ({ page }) => {
    await open(page, teamAtWork());
    await expect(page.locator('button.team-agent-row .agent-name-tag')).toHaveText(['Claude', 'Grok', 'ChatGPT']);
    await expect(row(page, 'claude').locator('.work-bar')).toHaveCount(3);
    await expect(row(page, 'grok').locator('.work-bar.working')).toHaveCount(1);

    const boxes = await page.evaluate(() => {
      const box = (id: string) => document.querySelector(`[data-step="${id}"]`)!.getBoundingClientRect();
      return { plan: box('plan'), first: box('draft-s1'), other: box('draft-s3'), waits: box('draft-s2') };
    });
    expect(boxes.plan.right).toBeLessThanOrEqual(boxes.first.left);
    expect(Math.abs(boxes.first.left - boxes.other.left)).toBeLessThan(2);
    expect(boxes.waits.left).toBeGreaterThan(boxes.first.right);

    // The bar of a step that goes on grows.
    const width = () => row(page, 'codex').locator('.work-bar').evaluate((el) => el.getBoundingClientRect().width);
    const before = await width();
    await expect.poll(width, { timeout: 6000 }).toBeGreaterThan(before + 0.5);
    await expect(page.getByText('How much each did')).toBeVisible();
    await expectNoSideways(page);
    expect(await smallTargets(page, '.team-progress-card')).toEqual([]);
    expect(await page.evaluate(() => window.__violations)).toEqual([]);
  });

  test('tells how much each did, by time, text and steps', async ({ page }) => {
    await open(page, teamAtWork());
    await page.getByRole('button', { name: /How much each did/ }).click();
    const card = page.locator('.team-progress-card');
    await expect(card.getByText(/^Grok did the most: \d+% of the working time\.$/)).toBeVisible();
    await card.getByRole('radio', { name: 'Steps' }).click();
    await expect(card.getByText('Only Claude finished a step.')).toBeVisible();
    await expect(card.locator('.work-amounts li').first()).toContainText('3 steps');
    // The arrow keys move the choice, like in any group of radio buttons.
    await page.keyboard.press('ArrowLeft');
    await expect(card.getByRole('radio', { name: 'Text written' })).toBeFocused();
    await expect(card.locator('.work-amounts li').first()).toContainText('words');
    await card.getByText('Every step as a list').click();
    await expect(card.getByRole('row')).toHaveCount(6);
    await expect(card.getByRole('row').nth(1)).toContainText(/ClaudeMade the plan.*0:01.*22\ss/);
    await expectNoSideways(page);
  });

  test('opens a step with its facts and its text', async ({ page }) => {
    await open(page, teamAtWork());
    await row(page, 'claude').locator('[data-step="draft-s1"]').click();
    const sheet = page.getByRole('dialog', { name: 'Claude' });
    await expect(sheet.getByRole('heading', { name: 'Wrote “Week by week plan”' })).toBeVisible();
    await expect(sheet.locator('.work-facts')).toContainText('1 min 14 s');
    await expect(sheet.locator('.work-facts')).toContainText('5,200 read, 640 written');
    await expect(sheet.locator('.markdown-body')).toContainText('The checkout needs a test');
    // Done is done: nothing to stop or to give away.
    await expect(sheet.getByRole('button', { name: /^Stop|^Give/ })).toHaveCount(0);

    await sheet.getByRole('button', { name: /3\. Help/ }).click();
    await expect(sheet.getByRole('heading', { name: 'Answered a teammate' })).toBeVisible();
    expect(await smallTargets(page, 'dialog[open]')).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(row(page, 'claude')).toBeFocused();
  });

  test('follows the text of a step that goes on', async ({ page }) => {
    await open(page, teamAtWork());
    await row(page, 'codex').click();
    const sheet = page.getByRole('dialog', { name: 'ChatGPT' });
    await expect(sheet.locator('.work-facts')).toContainText('48 words');
    await emit(page, 'message.done', {
      message: stepAt('draft-s2', 'codex', 86, 90, {
        stepRoleLabel: 'Accountant',
        content: `${text(48)} and the costs are clear now.`,
      }),
    });
    await expect(sheet.locator('.team-status-pill')).toHaveText('Done');
    await expect(sheet.locator('.markdown-body')).toContainText('the costs are clear now');
  });
});

test.describe('an agent that waits for a free place', () => {
  test('is shown as waiting everywhere, and works from the moment it has a place', async ({ page }) => {
    await open(page, teamInLine());
    const waits = 'Waiting for a free place. Next: “Budget”';
    await expect(page.getByRole('button', { name: 'Who does what. 1 agent working' })).toHaveText('1');
    await expect(row(page, 'codex')).toContainText(waits);
    await expect(row(page, 'codex').locator('.team-status-pill')).toHaveText('Waiting');
    await expect(row(page, 'codex').locator('.team-agent-row-time')).toHaveCount(0);
    await expect(row(page, 'codex').locator('.work-bar')).toHaveCount(0);
    await page.getByRole('button', { name: /How much each did/ }).click();
    const amount = page.locator('.team-progress-card .work-amounts li[data-agent="codex"]');
    await expect(amount).toContainText('0 s');
    await page.getByText('Every step as a list').click();
    await expect(page.locator('.team-progress-card').getByRole('row', { name: /ChatGPT/ })).toContainText(waits);

    const workload = fakeWorkload(7);
    const [here] = workload.now;
    const steps = [here!.steps[0]!, { ...here!.steps[2]!, state: 'queued' as const, messageId: 'draft-s2', waitsFor: [] }];
    const screen = await openWork(page, () => ({ ...workload, now: [{ ...here!, steps }] }));
    await expect(screen.getByText('1 agent working')).toBeVisible();
    await expect(screen.getByRole('listitem').filter({ hasText: waits })).toContainText('Waiting');
    await expect(screen.getByRole('button', { name: 'Stop ChatGPT: “Budget”' })).toBeVisible();
    await expectNoSideways(page);
    await screen.getByRole('button', { name: 'Close' }).click();

    await row(page, 'codex').click();
    const sheet = page.getByRole('dialog', { name: 'ChatGPT' });
    await expect(sheet.getByRole('heading', { name: waits })).toBeVisible();
    await expect(sheet.locator('.work-facts')).toContainText(/Waitingsince .*So far1 min [2-5]\d s/);
    await expect(sheet.getByText('This one starts as soon as another is done.', { exact: false })).toBeVisible();

    await emit(page, 'message.place', { messageId: 'draft-s2', agentId: 'codex', gotPlaceAt: Date.now() });
    await expect(sheet.getByRole('heading', { name: 'Writing “Budget”' })).toBeVisible();
    await expect(sheet.locator('.work-facts')).toContainText(/So far\d s/);
    await expect(sheet.locator('.work-facts')).toContainText(/Waited before1 min [2-5]\d s/);
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('button', { name: 'Who does what. 2 agents working' })).toHaveText('2');
    await expect(row(page, 'codex').locator('.team-agent-row-time')).toHaveText(/^0:0\d$/);
    await expect(row(page, 'codex').locator('.work-bar.working')).toHaveCount(1);
    await expect(amount).toContainText(/%(under )?[1-9] s$/);
  });
});

test('a step that began yesterday says since which day', async ({ page }) => {
  await page.clock.setSystemTime(Date.now() + 86_400_000);
  await open(page, teamInLine());
  await row(page, 'codex').click();
  const facts = page.getByRole('dialog', { name: 'ChatGPT' }).locator('.work-facts');
  await expect(facts).toContainText(/Waitingsince \p{L}+ \d+, \d+:\d\d/u);
});

test.describe('handing work over', () => {
  test('asks before an agent is stopped, then gives the part to the other agent', async ({ page }) => {
    await open(page, teamAtWork());
    const sent: unknown[] = [];
    await page.route(`**/api/runs/${RUN_ID}/work-items/*/assign`, (route) => {
      sent.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
      return route.fulfill({ status: 202, json: { ok: true } });
    });
    await row(page, 'grok').click();
    const sheet = page.getByRole('dialog', { name: 'Grok' });
    await sheet.getByRole('button', { name: 'Give to another agent: “Risks and how to handle them”' }).click();
    const who = sheet.getByRole('group', { name: /^Who should do/ });
    await expect(who).toBeFocused();
    await expect(who.getByRole('button', { name: /ChatGPT/ })).toContainText('Writing “Budget”');
    await expect(who.getByRole('button', { name: /Claude/ })).toContainText('91% of its limit used');
    expect(await smallTargets(page, 'dialog[open]')).toEqual([]);

    await who.getByRole('button', { name: /Antigravity/ }).click();
    await expect(sheet.getByText(/Antigravity gets the \d+ words Grok wrote so far and finishes the part/)).toBeVisible();
    expect(sent).toEqual([]);
    await sheet.getByRole('button', { name: 'Leave it with Grok' }).click();
    await expect(sheet.getByRole('button', { name: /^Give to/ })).toBeFocused();

    await sheet.getByRole('button', { name: /^Give to/ }).click();
    await sheet.getByRole('button', { name: /Antigravity/ }).click();
    await sheet.getByRole('button', { name: 'Give it to Antigravity' }).click();
    await expect(page.getByText('Antigravity takes over “Risks and how to handle them”.')).toBeVisible();
    expect(sent).toEqual([[`/api/runs/${RUN_ID}/work-items/item-s3/assign`, { owner: 'antigravity' }]]);

    // Somebody who is at work already may not begin at once.
    await sheet.getByRole('button', { name: /^Give to/ }).click();
    await sheet.getByRole('button', { name: /^ChatGPT/ }).click();
    await sheet.getByRole('button', { name: 'Give it to ChatGPT' }).click();
    await expect(
      page.getByText('ChatGPT takes over “Risks and how to handle them” as soon as a place is free.'),
    ).toBeVisible();
  });

  for (const [status, words] of [
    [404, 'This part is not there any more. Nothing was changed.'],
    [409, 'This part cannot be handed over any more. Nothing was changed.'],
  ] as const) {
    test(`says in plain words that it was too late (${status})`, async ({ page }) => {
      await open(page, teamAtWork());
      await page.route('**/work-items/*/assign', (route) => route.fulfill({ status, body: '' }));
      const sheet = await openWork(page);
      // Nothing is written yet, so there is nothing to ask.
      await sheet.getByRole('button', { name: 'Give to another agent: “Budget”' }).click();
      await sheet.locator('.work-helper', { hasText: 'Antigravity' }).click();
      await expect(page.getByText(words)).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Give to another agent: “Budget”' })).toBeVisible();
    });
  }

  test('stops one agent after a question', async ({ page }) => {
    await open(page, teamAtWork());
    const sent: unknown[] = [];
    await page.route(`**/api/runs/${RUN_ID}/stop`, (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    const sheet = await openWork(page);
    const stop = sheet.getByRole('button', { name: 'Stop Grok: “Risks and how to handle them”' });
    await stop.click();
    await expect(sheet.getByText(/Another agent may take the part over/)).toBeVisible();
    await sheet.getByRole('button', { name: 'Let it go on' }).click();
    expect(sent).toEqual([]);
    await stop.click();
    await sheet.getByRole('group').getByRole('button', { name: 'Stop this part' }).click();
    await expect(page.getByText('Grok stopped working on “Risks and how to handle them”.')).toBeVisible();
    // An agent can write two parts at once: the message says which one.
    expect(sent).toEqual([{ agentId: 'grok', messageId: 'draft-s3' }]);
  });

  test('says who took a part over in the list and in the step', async ({ page }) => {
    const begun = stepAt('begun', 'grok', 60, 20, { stepRoleLabel: 'Skeptic', status: 'aborted' });
    const taken = stepAt('draft-s3', 'codex', 40, 20, { stepRoleLabel: 'Skeptic' });
    await open(page, teamConversation({
      runs: [fakeRun({ planJson: JSON.stringify(PLAN) })],
      messages: [...teamConversation().messages, begun, taken],
      workItems: fakeWorkItems({ s3: 'completed' }, { s3: 'codex' }),
    }));
    const passed = 'Passed “Risks and how to handle them” to ChatGPT';
    await page.locator('.work-how-much-toggle').click();
    await page.getByText('Every step as a list').click();
    await expect(page.getByRole('row', { name: /Grok/ })).toContainText(passed);
    await page.locator('.work-bar[data-agent="grok"], [data-agent="grok"] .work-bar').first().click();
    await expect(page.getByRole('dialog', { name: 'Grok' }).getByRole('heading', { name: passed })).toBeVisible();
  });

  test('leaves the choice to the plan while the owner checks it, and leads there', async ({ page }) => {
    await open(page, teamAtWork());
    await fakeOtherThread(page);
    const workload = fakeWorkload(7);
    const [here, other] = workload.now;
    const plan = { ...here!, threadId: 'other-thread', threadTitle: 'Party', status: 'waiting_steer' as const };
    const sheet = await openWork(page, () => ({ ...workload, now: [other!, { ...plan, steps: plan.steps.slice(2, 3) }] }));
    const first = sheet.getByRole('article').first();
    await expect(first).toContainText('Waits for you to check the plan');
    await expect(first.getByRole('button', { name: /^Give to/ })).toHaveCount(0);
    await first.getByRole('button', { name: 'Go there' }).click();
    await expect(page).toHaveURL(/\/t\/other-thread$/);
  });

  test('tells two parts of one agent with the same role apart', async ({ page }) => {
    const items = fakeWorkItems({}, { s1: 'grok' }).map((item) => ({ ...item, role: 'Specialist' }));
    await open(page, teamConversation({ runs: [fakeRun({ planJson: JSON.stringify(PLAN) })], workItems: items }));
    // Started in one order, first words in the other.
    for (const id of ['s1', 's3']) {
      const message = stepAt(`now-${id}`, 'grok', 5, null, { stepRoleLabel: 'Specialist', content: text(id === 's1' ? 20 : 30) });
      await emit(page, 'message.started', { message });
      await emit(page, 'team.subtask.started', { workItemId: `item-${id}`, subtaskId: id, owner: 'grok', messageId: message.id });
    }
    await expect(row(page, 'grok')).toContainText('Writing “Week by week plan” and “Risks and how to handle them” · 50 words so far');
    await emit(page, 'message.done', { message: stepAt('now-s3', 'grok', 5, 5, { stepRoleLabel: 'Specialist' }) });
    await expect(row(page, 'grok')).toContainText('Writing “Week by week plan” · 20 words so far');
  });
});

test.describe('after the work', () => {
  test('stays available under “How the team did it”', async ({ page }) => {
    await open(page, teamDone());
    await expect(page.locator('.work-timeline')).toHaveCount(0);
    await page.getByRole('button', { name: /How the team did it/ }).click();
    const section = page.getByRole('region', { name: 'Who did what' });
    await expect(section.locator('button.team-agent-row')).toHaveCount(4);
    await expect(row(page, 'antigravity')).toContainText('Did not finish writing “Risks and how to handle them”');
    await expect(row(page, 'codex')).toContainText("Wrote “Budget”, checked the others' work and fixed “Budget”");
    await expect(section.getByText(/Empty bar: did not finish\./)).toBeVisible();
    await expect(section.getByText(/^Claude did the most/)).toBeVisible();
    await expectNoSideways(page);
  });

  test('is one quiet line under answers side by side, and open while they are written', async ({ page }) => {
    const answers = [
      stepAt('a1', 'claude', 40, 31, { kind: 'reply' }),
      stepAt('a2', 'grok', 40, null, { kind: 'reply' }),
    ];
    const conversation = teamConversation({
      thread: fakeThread({ defaultMode: 'parallel' }),
      runs: [fakeRun({ mode: 'parallel', moderatorAgent: null, selectedAgents: ['claude', 'grok'] })],
      messages: [...teamConversation().messages, ...answers],
    });
    await open(page, conversation);
    const strip = page.getByRole('region', { name: 'Who did what' });
    await expect(strip.getByRole('button', { name: 'Who is doing what' })).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, 'grok')).toContainText('Answering');
    await emitAll(page, [
      { type: 'message.done', payload: { message: stepAt('a2', 'grok', 41, 41, { kind: 'reply' }) } },
      { type: 'run.completed', payload: { run: { ...conversation.runs[0], status: 'completed' } } },
    ]);
    const closed = strip.getByRole('button', { name: /Who did what/ });
    await expect(closed).toHaveAttribute('aria-expanded', 'false');
    await expect(closed).toContainText(/Claude.31.s · Grok.41.s/);
    await closed.click();
    await expect(strip.locator('.work-bar')).toHaveCount(2);
  });

  test('has nothing to show for a single answer', async ({ page }) => {
    await open(
      page,
      teamConversation({
        runs: [fakeRun({ mode: 'parallel', status: 'completed', selectedAgents: ['claude'] })],
        messages: [...teamConversation().messages, fakeMessage({ id: 'only', latencyMs: 4000, content: 'Yes.' })],
      }),
    );
    await expect(page.getByText('Yes.', { exact: true })).toBeVisible();
    await expect(page.locator('.work-strip')).toHaveCount(0);
  });
});

test.describe('the work screen', () => {
  test('counts the agents at work on its button', async ({ page }) => {
    await open(page, teamAtWork());
    await expect(page.getByRole('button', { name: 'Who does what. 2 agents working' })).toBeVisible();
  });

  test('says on its button when other conversations are at work or need the owner', async ({ page }) => {
    let others: Array<{ id: string; activeRunStatus: string | null }> = [];
    await page.route('**/api/threads', (route) =>
      route.fulfill({ json: { threads: [{ ...fakeThread(), activeRunStatus: 'running' }, ...others.map((o) => ({ ...fakeThread(o), ...o }))] } }),
    );
    await open(page, teamAtWork());
    const button = page.getByRole('button', { name: /^Who does what/ });
    await expect(button).toHaveText('2');
    others = [{ id: 'b', activeRunStatus: 'running' }];
    await emit(page, 'run.paused', { runId: 'none' });
    await expect(button).toHaveText('2+');
    await expect(button).toHaveAccessibleName('Who does what. 2 agents working here, and more in another conversation');
    others = [{ id: 'b', activeRunStatus: 'queued' }];
    await emit(page, 'run.paused', { runId: 'none' });
    await expect(button).toHaveText('2');
    await expect(button).toHaveAccessibleName('Who does what. 2 agents working. Another conversation waits for a free place');
    others = [{ id: 'b', activeRunStatus: 'waiting_steer' }];
    await emit(page, 'run.paused', { runId: 'none' });
    await expect(button).toHaveText('!');
    await expect(button).toHaveAccessibleName('Who does what. 2 agents working. Another conversation waits for you');
  });

  test('shows who works on what in every conversation and leads there', async ({ page }) => {
    await open(page, teamAtWork());
    await fakeOtherThread(page);
    const sheet = await openWork(page);
    const here = sheet.getByRole('article', { name: 'Plan the shop launch' });
    await expect(here.getByRole('listitem').filter({ hasText: 'ChatGPT' })).toContainText('Next: “Budget”. Waits for Claude (“Week by week plan”)');
    await expect(here.getByRole('listitem').first()).toContainText(/Writing “Risks and how to handle them”2:[45]\d/);
    await sheet.getByRole('button', { name: /Names for the summer campaign/ }).click();
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL(/\/t\/other-thread$/);
  });

  test('compares agents for a period and for every day of it', async ({ page }) => {
    await open(page, teamAtWork());
    const asked: string[] = [];
    const sheet = await openWork(page, (query) => {
      asked.push(query.toString());
      return query.has('threadId') ? fakeWorkload(0, { days: [] }) : fakeWorkload(Number(query.get('days')));
    });
    const claude = sheet.locator('.work-amounts li').nth(1);
    await expect(claude).toContainText(/Claude53%2 h 20 min.*58 steps · 1 did not finish/);
    await expect(claude).toContainText('Writing 1 h 11 min, final answers 38 min');

    const readout = sheet.locator('.work-readout');
    await expect(readout).toContainText('Today: 48 min');
    await sheet.locator('.work-day').nth(5).click();
    await expect(readout).toContainText('Claude 38 min, Grok 21 min, ChatGPT 12 min, Antigravity 5 min'.split(', ')[0]!);
    const slider = sheet.getByRole('slider', { name: 'Day' });
    await slider.focus();
    await page.keyboard.press('Home');
    await expect(readout).toContainText('Claude 14 min, Grok 6 min, ChatGPT 3 min');
    await expect(slider).toHaveAttribute('aria-valuetext', /Claude 14 min, Grok 6 min/);
    await sheet.getByText('Days as a table').click();
    await expect(sheet.getByRole('row')).toHaveCount(7);

    await sheet.getByRole('radio', { name: '30 days' }).click();
    await expect(sheet.locator('.work-day')).toHaveCount(30);
    await sheet.getByRole('radio', { name: 'This chat' }).click();
    await expect(sheet.locator('.work-day')).toHaveCount(0);
    expect(asked).toEqual(expect.arrayContaining(['days=7', 'days=30', `threadId=${THREAD_ID}`]));
    await expectNoSideways(page);
    expect(await smallTargets(page, 'dialog[open]')).toEqual([]);
    expect(await page.evaluate(() => window.__violations)).toEqual([]);
  });

  test('sets how much work an agent gets, and takes it back when that fails', async ({ page }) => {
    await open(page, teamAtWork());
    let works = true;
    const sent: unknown[] = [];
    await page.route('**/api/workload/share/**', (route) => {
      sent.push([route.request().method(), route.request().url().split('/').pop(), route.request().postDataJSON()]);
      return works
        ? route.fulfill({ json: { shares: { antigravity: 'normal', claude: 'less', grok: 'more', codex: 'more' } } })
        : route.fulfill({ status: 500, json: {} });
    });
    const sheet = await openWork(page);
    await expect(sheet.getByText('Guides Auto and team plans. Agents you pick yourself always take part.')).toBeVisible();
    // How full each one is stands on its own page, which is one tap away.
    await expect(sheet.getByRole('progressbar', { name: 'Claude, Week' })).toHaveCount(0);
    const grok = sheet.getByRole('radiogroup', { name: 'How much work Grok gets' });
    await expect(grok.getByRole('radio', { name: 'Normal' })).toBeChecked();
    await grok.getByRole('radio', { name: 'More' }).click();
    await expect(grok.getByRole('radio', { name: 'More' })).toBeChecked();
    await expect.poll(() => sent).toEqual([['PUT', 'grok', { share: 'more' }]]);
    works = false;
    await grok.getByRole('radio', { name: 'Less' }).click();
    await expect(page.getByText('Could not save that. Try again.')).toBeVisible();
    await expect(grok.getByRole('radio', { name: 'More' })).toBeChecked();
  });

  test('has words for loading, nothing, a problem and no connection', async ({ page }) => {
    await open(page, teamConversation({ runs: [], messages: [] }));
    let answer: 'wait' | 'fail' | 'nothing' = 'wait';
    let release = () => {};
    await page.route('**/api/workload?**', async (route) => {
      if (answer === 'wait') await new Promise<void>((resolve) => (release = resolve));
      if (answer === 'fail') return route.fulfill({ status: 500, json: {} });
      const nobody = fakeWorkload(7).agents.map((a) => ({ ...a, steps: 0, failed: 0, workingMs: 0, words: 0, byKind: {} }));
      return route.fulfill({ json: fakeWorkload(7, { now: [], agents: nobody, days: [] }) });
    });
    await page.getByRole('button', { name: 'Who does what' }).click();
    const sheet = page.getByRole('dialog', { name: 'Who does what' });
    await expect(sheet.getByRole('status')).toHaveText('Loading who does what');
    answer = 'fail';
    release();
    await expect(sheet.getByRole('alert')).toContainText('Could not load who does what.');
    answer = 'nothing';
    await sheet.getByRole('button', { name: 'Try again' }).click();
    await expect(sheet.getByText('Nobody is working right now.')).toBeVisible();
    await expect(sheet.getByText('Nobody did anything in the last 7 days.')).toBeVisible();

    answer = 'fail';
    await sheet.getByRole('radio', { name: 'Today' }).click();
    await expect(sheet.getByText(/^Could not refresh\. This is from/)).toBeVisible();
    // Nothing is known about today, so it must not say that nobody did anything.
    await expect(sheet.getByText('These figures could not be loaded.')).toBeVisible();
  });

  test('asks the server only while it is open', async ({ page }) => {
    await open(page, teamAtWork());
    let asked = 0;
    const sheet = await openWork(page, (query) => {
      asked += 1;
      return fakeWorkload(Number(query.get('days')));
    });
    await expect(sheet.getByText('Plan the shop launch')).toBeVisible();
    const before = asked;
    // A step that ends is shown at once, not at the next turn of the clock.
    await emit(page, 'message.done', { message: stepAt('draft-s2', 'codex', 86, 86) });
    await expect.poll(() => asked, { timeout: 3000 }).toBeGreaterThan(before);
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(sheet).toBeHidden();
    const closed = asked;
    await page.waitForTimeout(5600);
    expect(asked).toBe(closed);
  });

  test('fits the smallest phone and a desktop, and keeps still when asked to', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, teamAtWork());
    await expectNoSideways(page);
    const sheet = await openWork(page);
    await expect(sheet.getByText('Per day')).toBeAttached();
    await expectNoSideways(page);
    await sheet.getByRole('radio', { name: '30 days' }).click();
    await expect(sheet.locator('.work-day')).toHaveCount(30);
    await expectNoSideways(page);
    expect(await smallTargets(page, 'dialog[open]')).toEqual([]);
    const moving = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
    expect(moving).toBe(0);

    // The control for the days is hidden, but what it changes and the way out stay in view.
    await sheet.getByRole('slider', { name: 'Day' }).focus();
    await expect(sheet.locator('.work-days-chart')).toBeInViewport({ ratio: 0.9 });
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 1280, height: 860 });
    const columns = await sheet.evaluate((el) => {
      const left = (selector: string) => el.querySelector(selector)!.getBoundingClientRect().left;
      return { now: left('.work-now'), much: left('.work-much') };
    });
    expect(columns.much).toBeGreaterThan(columns.now + 300);
    await expectNoSideways(page);
  });

  test('stays readable with large text on a small phone', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => (document.documentElement.style.fontSize = '200%')));
    await open(page, teamAtWork());
    const overlaps = await page.locator('.team-agent-row-head').evaluateAll((heads) =>
      heads.filter((head) => {
        const [name, state] = ['.agent-name-tag', '.team-status-pill'].map((s) => head.querySelector(s)!.getBoundingClientRect());
        return name!.right > state!.left && name!.bottom > state!.top && state!.bottom > name!.top;
      }).length,
    );
    expect(overlaps).toBe(0);
    const sheet = await openWork(page);
    const names = sheet.locator('.work-run-steps .agent-name-tag');
    expect(await names.evaluateAll((all) => all.filter((name) => name.getClientRects().length > 1 || name.clientHeight > 50).length)).toBe(0);
    await sheet.getByText('Days as a table').click();
    await expectNoSideways(page);
    // The table is wider than the phone and moves on its own.
    const table = sheet.locator('.fold-body').filter({ has: page.getByRole('table') });
    expect(await table.evaluate((el) => [el.scrollWidth > el.clientWidth, getComputedStyle(el).overflowX])).toEqual([true, 'auto']);
  });

  test('has real figures after a real run', async ({ page }) => {
    await watchPolicy(page);
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
    await page.getByRole('button', { name: /^Who does what/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Who does what' });
    await sheet.getByRole('radio', { name: 'This chat' }).click();
    await expect(sheet.locator('.work-figures')).toContainText(/1 step/, { timeout: 20_000 });
    await sheet.getByRole('radiogroup', { name: 'How much work Claude gets' }).getByRole('radio', { name: 'More' }).click();
    await page.reload();
    await page.getByRole('button', { name: /^Who does what/ }).click();
    const claude = page.getByRole('radiogroup', { name: 'How much work Claude gets' });
    await expect(claude.getByRole('radio', { name: 'More' })).toBeChecked();
    await claude.getByRole('radio', { name: 'Normal' }).click();
    expect(await page.evaluate(() => window.__violations)).toEqual([]);
  });
});
