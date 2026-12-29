import { expect, test, type Page } from '@playwright/test';
import {
  PLAN,
  RUN_ID,
  emit,
  fakeMessage,
  fakeRun,
  fakeWorkItems,
  openFake,
  teamConversation,
} from './fakes.js';

/** What the owner types at the team's plan reaches the team or stays on this device. */

const questions = [
  { id: 'q1', question: 'Who is this for?', assumption: 'For adults.' },
  { id: 'q2', question: 'What is the budget?', assumption: '' },
  { id: 'q3', question: 'Inside or outside?', assumption: 'Outside.' },
];
const plan = { ...PLAN, questions };
const planJson = JSON.stringify(plan);
const waitingRun = () => fakeRun({ status: 'waiting_steer', planJson });

const card = (page: Page) => page.locator('section[aria-label="Check the team\'s plan"]');
const answer = (page: Page, question: string) => card(page).getByRole('textbox', { name: question });
const left = (page: Page) => page.locator('section[aria-label="Not sent to the team"]');
const box = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

const wait = (page: Page, deadlineMs: number | null = Date.now() + 299_000) =>
  emit(page, 'team.plan.waiting', { plan, workItems: fakeWorkItems({}), deadlineMs });

const goOn = (page: Page, by: 'user' | 'timeout') =>
  emit(page, 'team.plan.approved', { plan, workItems: fakeWorkItems({ s1: 'running' }), by, solo: false });

/** Counts the requests that stop the clock. */
async function countHolds(page: Page, status = 200): Promise<{ count: number }> {
  const holds = { count: 0 };
  await page.route(`**/api/runs/${RUN_ID}/plan/hold`, (route) => {
    holds.count += 1;
    return route.fulfill({ status, json: status === 200 ? { ok: true } : { error: { code: 'INTERNAL', message: 'No' } } });
  });
  return holds;
}

test('the team waits as soon as the owner begins to answer', async ({ page }) => {
  const holds = await countHolds(page);
  await openFake(page, teamConversation());
  await wait(page);
  await expect(card(page)).toContainText('Starts by itself in');
  await answer(page, 'What is the budget?').pressSequentially('200 euros');
  await expect(card(page)).toContainText('Waits for you');
  await expect(card(page).getByRole('button', { name: 'Wait for me' })).toHaveCount(0);
  expect(holds.count).toBe(1);
  await wait(page, null);
  await expect(answer(page, 'What is the budget?')).toHaveValue('200 euros');
  await expect(card(page)).toContainText('Waits for you');
});

test('the owner can ask the team to wait before answering', async ({ page }) => {
  await countHolds(page);
  await openFake(page, teamConversation());
  await wait(page);
  const button = card(page).getByRole('button', { name: 'Wait for me' });
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await button.click();
  await expect(card(page)).toContainText('Waits for you');
});

test('answers are still there after looking at another conversation and after a reload', async ({ page }) => {
  await countHolds(page);
  const conversation = teamConversation({ runs: [waitingRun()], workItems: fakeWorkItems({}) });
  await openFake(page, conversation);
  await answer(page, 'Who is this for?').fill('For children.');
  await card(page).getByLabel('Note for the team (optional)').fill('No fireworks.');
  await card(page).getByLabel('Who does “Budget”').selectOption('grok');
  await card(page).getByRole('button', { name: /^Remove “Risks/ }).click();

  await page.getByRole('button', { name: 'Open conversations' }).click();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
  await page.goBack();

  const isAllThere = async () => {
    await expect(answer(page, 'Who is this for?')).toHaveValue('For children.');
    await expect(card(page).getByLabel('Note for the team (optional)')).toHaveValue('No fireworks.');
    await expect(card(page).getByLabel('Who does “Budget”')).toHaveValue('grok');
    await expect(card(page).getByRole('button', { name: /^Put back “Risks/ })).toBeVisible();
  };
  await isAllThere();
  await page.reload();
  await isAllThere();
});

test('answers that were too late can still be sent', async ({ page }) => {
  await countHolds(page, 500);
  await openFake(page, teamConversation());
  await wait(page);
  await answer(page, 'Who is this for?').fill('For children.');
  await expect(card(page)).toContainText('Starts by itself in');
  await goOn(page, 'timeout');
  await expect(left(page)).toContainText('Who is this for?');
  await expect(left(page)).toContainText('For children.');
  await expect(page.getByText('Nobody answered')).toHaveCount(0);

  let note = '';
  let works = false;
  await page.route(`**/api/runs/${RUN_ID}/interject`, (route) => {
    note = (route.request().postDataJSON() as { content: string }).content;
    return works
      ? route.fulfill({ json: { ok: true, message: fakeMessage({}), appliedTo: 'next_step' } })
      : route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'Not now' } } });
  });
  await left(page).getByRole('button', { name: 'Send it now' }).click();
  await expect(page.getByText('Not now')).toBeVisible();
  await expect(left(page)).toContainText('For children.');
  works = true;
  await left(page).getByRole('button', { name: 'Send it now' }).click();
  await expect(left(page)).toHaveCount(0);
  expect(note).toContain('You asked: "Who is this for?"\n  My answer: For children.');
});

test('answers stay at the plan when the Mac could not take them', async ({ page }) => {
  await countHolds(page);
  await page.route(`**/api/runs/${RUN_ID}/plan`, (route) =>
    route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'Not now' } } }),
  );
  await openFake(page, teamConversation({ runs: [waitingRun()], workItems: fakeWorkItems({}) }));
  await answer(page, 'Who is this for?').fill('For children.');
  await card(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByText('Not now')).toBeVisible();
  await expect(answer(page, 'Who is this for?')).toHaveValue('For children.');
  await page.reload();
  await expect(answer(page, 'Who is this for?')).toHaveValue('For children.');
});

test('stopping the team gives the typed text back', async ({ page }) => {
  await countHolds(page);
  await openFake(page, teamConversation({ runs: [waitingRun()], workItems: fakeWorkItems({}) }));
  await box(page).or(page.getByRole('textbox', { name: 'Note for the agents' })).waitFor();
  await card(page).getByLabel('Note for the team (optional)').fill('No fireworks.');
  await emit(page, 'run.completed', { run: fakeRun({ status: 'aborted', planJson, finishedAt: Date.now() }) });
  await left(page).getByRole('button', { name: 'Put it in the message box' }).click();
  await expect(left(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('No fireworks.');
});

test('what the team has does not come back as unsent', async ({ page }) => {
  await countHolds(page);
  await openFake(page, teamConversation());
  await wait(page);
  await answer(page, 'Who is this for?').fill('For children.');
  // The news that the team goes on overtakes the reply to the request.
  await page.route(`**/api/runs/${RUN_ID}/plan`, async (route) => {
    await goOn(page, 'user');
    await expect(card(page)).toBeHidden();
    await expect(left(page)).toHaveCount(0);
    await route.fulfill({ json: { ok: true } });
  });
  await card(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('section[aria-label="Team progress"]')).toBeVisible();
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('plan')));
  await expect.poll(stored).toEqual([]);
  await expect(left(page)).toHaveCount(0);
});

test('a plan is shown from its top, and says how many questions are open', async ({ page }) => {
  await countHolds(page);
  const long = `Plan our street party. ${'It should be nice for everybody who lives here. '.repeat(25)}`;
  const base = teamConversation();
  await openFake(page, { ...base, messages: base.messages.map((m) => ({ ...m, content: m.role === 'user' ? long : m.content })) });
  await wait(page);
  await expect(card(page).getByRole('heading', { name: 'Check the plan' })).toBeInViewport({ ratio: 1 });
  await expect(answer(page, 'Who is this for?')).toBeInViewport();
  await expect(page.getByRole('button', { name: /New text/ })).toHaveCount(0);

  await expect(card(page)).toContainText('3 questions are still open.');
  await answer(page, 'Who is this for?').fill('For children.');
  await answer(page, 'What is the budget?').fill('200 euros');
  await expect(card(page)).toContainText('One question is still open.');
  await answer(page, 'Inside or outside?').fill('Inside');
  await expect(card(page)).not.toContainText('still open');
  // Typing further down does not throw the owner back to the top.
  await expect(answer(page, 'Inside or outside?')).toBeInViewport();
});
