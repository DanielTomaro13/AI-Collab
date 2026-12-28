import { expect, test, type Page, type Route } from '@playwright/test';
import type { DecisionCard } from '../../src/shared/types.js';
import { fakeMessage, fakeRun, fakeThread, openFake, teamConversation } from './fakes.js';

const BRIEF = 'We open in May.';
const PATCH = `${'We start in Vienna, because the rents are lower there. '.repeat(6)}\nThis is the end of it.`;
const CARD: DecisionCard = {
  prompt: 'Which market first?',
  options: [
    { id: 'vienna', label: 'Vienna', action: 'apply_brief', recommended: true },
    { id: 'plan', label: 'Berlin', action: 'followup', promptText: 'Write the plan for Berlin.' },
    { id: 'again', label: 'Talk again', action: 'another_round' },
  ],
};

const card = (page: Page) => page.locator('.decision-card');
const option = (page: Page, name: string) => card(page).getByRole('button', { name: new RegExp(`^${name}`) });
const toast = (page: Page, text: string) => page.locator('.toast-item', { hasText: text });

const verdict = (decision: Partial<DecisionCard> = {}) =>
  JSON.stringify({ consensus: 'split', brief_patch: PATCH, decision_card: { ...CARD, ...decision } });

async function open(page: Page, brief = BRIEF) {
  const conversation = teamConversation({
    thread: fakeThread({ briefMd: brief }),
    runs: [fakeRun({ mode: 'council', status: 'completed', selectedAgents: ['claude', 'grok'] })],
    messages: [
      ...teamConversation().messages,
      fakeMessage({ id: 's', kind: 'synthesis', content: 'Both work.', parsedVerdictJson: verdict() }),
    ],
  });
  await openFake(page, conversation);
  await expect(card(page)).toBeVisible();
  return conversation;
}

const answer = (page: Page, reply: (route: Route) => object) =>
  page.route('**/api/decisions/s/resolve', (route) => route.fulfill(reply(route)));

const refuse = (page: Page, status: number, code: string, message: string) =>
  answer(page, () => ({ status, json: { error: { code, message, retryable: false } } }));

/** Stands in for the Room Brief on the Mac. */
async function keepBrief(page: Page): Promise<string[]> {
  const saved: string[] = [];
  await page.route('**/api/threads/*/brief', async (route) => {
    const { briefMd } = route.request().postDataJSON() as { briefMd: string };
    saved.push(briefMd);
    await route.fulfill({ json: { thread: fakeThread({ briefMd }) } });
  });
  return saved;
}

test('the card says what each choice does before it is made', async ({ page }) => {
  await open(page);
  await expect(option(page, 'Vienna')).toHaveAccessibleDescription(/^Adds this to the Room Brief: We start in Vienna/);
  await expect(option(page, 'Berlin')).toHaveAccessibleDescription(
    'Sends this as your next message: Write the plan for Berlin.',
  );
  await expect(option(page, 'Talk again')).toHaveAccessibleDescription(
    'Starts one more round with this: Talk again',
  );

  const text = card(page).locator('.decision-effect-text').first();
  const height = async () => (await text.boundingBox())!.height;
  const short = await height();
  await expect(card(page).getByRole('button', { name: 'Show all of it' })).toHaveCount(1);
  await card(page).getByRole('button', { name: 'Show all of it' }).click();
  expect(await height()).toBeGreaterThan(short * 1.5);
  await card(page).getByRole('button', { name: 'Show less' }).click();
  expect(await height()).toBe(short);
  // Reading the rest is not a choice.
  await expect(card(page)).not.toContainText('You chose');
  await expect(card(page).getByRole('alert')).toHaveCount(0);
});

test('a choice that changed the Room Brief can be undone', async ({ page }) => {
  await open(page);
  const saved = await keepBrief(page);
  const after = `${BRIEF}\n\n${PATCH}`;
  await answer(page, () => ({
    json: {
      ok: true,
      resolvedOptionId: 'vienna',
      action: 'apply_brief',
      message: fakeMessage({
        id: 's',
        kind: 'synthesis',
        content: 'Both work.',
        parsedVerdictJson: verdict({ resolvedOptionId: 'vienna', resolvedLabel: 'Vienna' }),
      }),
      briefMd: after,
      previousBriefMd: BRIEF,
    },
  }));
  await option(page, 'Vienna').click();
  await expect(card(page)).toContainText('You chose: Vienna');
  await expect(toast(page, 'Added to the Room Brief')).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page, 'Taken out again')).toBeVisible();
  expect(saved).toEqual([BRIEF]);
  await page.getByRole('button', { name: 'Open Room Brief' }).click();
  await expect(page.getByRole('textbox', { name: 'Room Brief' })).toHaveValue(BRIEF);
});

test('a full Room Brief is explained at the card, with the way to it', async ({ page }) => {
  await open(page);
  await refuse(page, 422, 'VALIDATION_ERROR', 'The Room Brief is full. Shorten it first, then choose this again.');
  await option(page, 'Vienna').click();
  const problem = card(page).getByRole('alert');
  await expect(problem).toContainText('The Room Brief is full. Shorten it first');
  await problem.getByRole('button', { name: 'Open Room Brief' }).click();
  await expect(page.getByRole('textbox', { name: 'Room Brief' })).toHaveValue(BRIEF);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(option(page, 'Vienna')).toBeEnabled();
});

test('a choice made elsewhere, or during an answer, shows what is going on', async ({ page }) => {
  const conversation = await open(page);
  await refuse(page, 409, 'RUN_CONFLICT', 'A run is already active for this thread.');
  const reloaded = page.waitForResponse('**/api/threads/fake-thread');
  // A tap on what it does counts like one on the name.
  await card(page).getByText('Write the plan for Berlin.').click({ force: true });
  await reloaded;
  await expect(card(page).getByRole('alert')).toHaveText(
    'An answer is still being written here. Choose again when it is finished.',
  );

  conversation.messages[1] = {
    ...conversation.messages[1]!,
    parsedVerdictJson: verdict({ resolvedOptionId: 'again', resolvedLabel: 'Talk again' }),
  };
  await refuse(page, 409, 'VALIDATION_ERROR', 'This was already decided: Talk again.');
  await option(page, 'Berlin').click();
  await expect(card(page)).toContainText('You chose: Talk again');
});

test('text the Room Brief has no room for is not cut off', async ({ page }) => {
  const full = 'x'.repeat(5_900);
  await open(page, full);
  const saved = await keepBrief(page);
  await page.getByRole('button', { name: 'Apply to Brief' }).click();
  await expect(toast(page, 'The Room Brief is full, so nothing was added.')).toBeVisible();
  expect(saved).toEqual([]);

  await page.locator('.toast-item').getByRole('button', { name: 'Open' }).click();
  const box = page.getByRole('textbox', { name: 'Room Brief' });
  await box.fill(`${full}${'y'.repeat(105)}`);
  await expect(page.getByText('That is 5 characters too many.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save Brief' })).toBeDisabled();
  await box.fill('Short again');
  await page.getByRole('button', { name: 'Save Brief' }).click();
  await expect.poll(() => saved).toEqual(['Short again']);
});

test('a text goes into the Room Brief once', async ({ page }) => {
  await open(page);
  const saved = await keepBrief(page);
  await page.getByRole('button', { name: 'Apply to Brief' }).click();
  await expect(toast(page, 'Added to the Room Brief')).toBeVisible();
  await expect(page.getByRole('button', { name: 'In the Room Brief' })).toBeDisabled();
  await expect(option(page, 'Vienna')).toHaveAccessibleDescription(/^The Room Brief already says this: We start/);
  expect(saved).toEqual([`${BRIEF}\n\n${PATCH.trim()}`]);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Apply to Brief' })).toBeEnabled();
});
