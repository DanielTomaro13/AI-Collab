import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { ProviderHealth, RunRecord } from '../../src/shared/types.js';
import { lines, makePdf } from '../pdf-maker.js';
import { THREAD_ID, emit, openFake, teamConversation } from './fakes.js';
import { ALL_READY } from './work-fakes.js';

const note = (page: Page) => page.getByRole('textbox', { name: 'Note for the agents' });
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const line = (page: Page) => page.getByRole('region', { name: 'Message for later' });
const sendLater = (page: Page) => page.getByRole('button', { name: 'Send when this answer is done' });

/** A team whose plan waits for the owner, so it is not done until the test says so. */
async function teamThatWaits(request: APIRequestContext): Promise<{ threadId: string; runId: string }> {
  const created = await request.post('/api/threads', { data: { title: 'A team at work' } });
  const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
  const res = await request.post(`/api/threads/${threadId}/runs`, {
    data: {
      content: 'Plan the opening of a bakery',
      mode: 'collaborate',
      routing: 'manual',
      selectedAgents: ['claude', 'grok'],
      quality: 'deep',
    },
  });
  const { run } = (await res.json()) as { run: RunRecord };
  await expect
    .poll(async () => {
      const { runs } = (await (await request.get(`/api/threads/${threadId}`)).json()) as { runs: RunRecord[] };
      return runs[0]?.status;
    })
    .toBe('waiting_steer');
  return { threadId, runId: run.id };
}

/** Everybody is ready except Claude, who is back in an hour. */
async function claudeAtLimit(page: Page, others = true): Promise<void> {
  const resetsAtMs = Date.now() + 3_600_000;
  const providers = (ALL_READY.providers as ProviderHealth[]).map((h) =>
    h.provider === 'claude' || !others
      ? { ...h, ready: false, circuitState: 'open_quota', resetsAtMs: h.provider === 'claude' ? resetsAtMs : resetsAtMs * 2 }
      : h,
  );
  await page.route('**/api/providers/health**', (route) => route.fulfill({ json: { providers } }));
}

test.describe('A message for later', () => {
  test('is left while a team works, seen on both devices, changed, cancelled and sent', async ({
    page,
    context,
    request,
  }) => {
    const { threadId, runId } = await teamThatWaits(request);
    await page.goto(`/t/${threadId}`);
    await expect(sendLater(page)).toHaveCount(0);
    await note(page).fill('And what does it cost?');
    await sendLater(page).click();
    await expect(line(page)).toContainText('Waits until this answer is done');
    await expect(line(page)).toContainText('And what does it cost?');
    await expect(note(page)).toHaveValue('');
    // One message at a time.
    await note(page).fill('Another one');
    await expect(sendLater(page)).toHaveCount(0);
    await note(page).fill('');

    const tablet = await context.newPage();
    await tablet.goto(`/t/${threadId}`);
    await expect(line(tablet)).toContainText('And what does it cost?');

    await line(page).getByRole('button', { name: 'Change' }).click();
    await expect(note(page)).toHaveValue('And what does it cost?');
    await expect(line(page)).toHaveCount(0);
    await expect(line(tablet)).toHaveCount(0);
    await note(page).fill('And how long does it take?');
    await sendLater(page).click();
    await expect(line(tablet)).toContainText('And how long does it take?');

    await line(tablet).getByRole('button', { name: 'Cancel' }).click();
    await expect(line(page)).toHaveCount(0);
    await tablet.getByRole('button', { name: 'Put it back' }).click();
    await expect(note(tablet)).toHaveValue('And how long does it take?');
    await sendLater(tablet).click();
    await expect(line(page)).toContainText('And how long does it take?');

    await request.post(`/api/runs/${runId}/stop`, { data: {} });
    await expect(page.locator('.user-bubble')).toHaveCount(2);
    await expect(page.locator('.user-bubble').last()).toContainText('And how long does it take?');
    await expect(line(page)).toHaveCount(0);
    await expect(line(tablet)).toHaveCount(0);
  });

  test('is offered for an agent at its limit, with the time, also in a new conversation', async ({ page }) => {
    await claudeAtLimit(page);
    await page.goto('/');
    await composer(page).fill('What is a good name for a bakery?');
    const offer = page.getByRole('button', { name: /^Send when/ });
    await expect(offer).toHaveCount(0);
    await composer(page).fill('@claude What is a good name for a bakery?');
    await expect(offer).toHaveText(/^Send when Claude is back \(.*\d:\d\d.*\)$/);

    const left = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/waiting'));
    await offer.click();
    expect((await left).postDataJSON()).toMatchObject({
      content: '@claude What is a good name for a bakery?',
      waitsFor: 'agents',
      agents: ['claude'],
    });
    // On the Mac nobody is at a limit, so it goes out at once, and only once.
    await expect(page.locator('.user-bubble')).toHaveCount(1);
    await expect(page.locator('.message-card').filter({ hasText: 'Claude' })).toBeVisible();
    await expect(composer(page)).toHaveValue('');
    await expect(line(page)).toHaveCount(0);
  });

  test('keeps the text in the box when the Mac could not take it', async ({ page }) => {
    await claudeAtLimit(page, false);
    await page.route('**/api/threads/*/waiting', (route) => route.abort());
    await page.goto('/');
    await composer(page).fill('A long and careful question');
    await page.getByRole('button', { name: /^Send when Claude is back/ }).click();
    await expect(page.getByText(/Could not reach your Mac/)).toBeVisible();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(composer(page)).toHaveValue('A long and careful question');
    await page.unroute('**/api/threads/*/waiting');
    await page.getByRole('button', { name: /^Send when Claude is back/ }).click();
    await expect(composer(page)).toHaveValue('');
    await expect(page.locator('.user-bubble')).toContainText('A long and careful question');
  });

  test('takes a PDF along once it is read, and so does changing the question', async ({ page }) => {
    await claudeAtLimit(page);
    await page.goto('/');
    const password = 'open sesame';
    const buffer = makePdf([{ content: lines(60, 100, ['The rent goes up by three per cent.']) }], { password });
    await page.locator('input.hidden-file-input').setInputFiles({ name: 'lease.pdf', mimeType: 'application/pdf', buffer });
    await composer(page).fill('@claude What do I pay now?');
    const offer = page.getByRole('button', { name: /^Send when Claude is back/ });
    await expect(page.getByText(/This PDF is locked/)).toBeVisible();
    await expect(offer).toBeDisabled();
    await page.locator('input[type="password"]').fill(password);
    await page.keyboard.press('Enter');
    await expect(offer).toBeEnabled();
    await offer.click();

    const card = page.locator('.user-bubble').getByRole('button', { name: /lease\.pdf/ });
    await expect(card).toBeVisible();
    await expect(page.locator('.message-card').filter({ hasText: 'Claude' })).toBeVisible();
    await expect(page.locator('.attachment-chip')).toHaveCount(0);
    await page.locator('.user-bubble-wrap').getByRole('button', { name: 'More for this message' }).click();
    await page.getByRole('button', { name: /Change and ask again/ }).click();
    await expect(composer(page)).toHaveValue('@claude What do I pay now?');
    await expect(page.locator('.attachment-chip')).toHaveText(['lease.pdf']);
  });

  test('that was not sent says why, and its text can be put back', async ({ page }) => {
    const waiting = {
      id: 'w1',
      text: 'And in English?',
      pictures: 1,
      files: 1,
      waitsFor: 'agents',
      agents: ['claude'],
      untilMs: null,
      problem: null as string | null,
    };
    await page.route(`**/api/threads/${THREAD_ID}/waiting`, (route) => route.fulfill({ json: { waiting } }));
    await openFake(page, teamConversation({ runs: [] }));
    await emit(page, 'waiting.updated', {});
    await expect(line(page)).toContainText('Waits until Claude is back');
    await expect(line(page)).toContainText('1 picture · 1 file · And in English?');

    waiting.problem = 'Claude is signed out.';
    await emit(page, 'waiting.updated', {});
    await expect(line(page)).toContainText('Not sent. Claude is signed out.');
    await page.route(`**/api/threads/${THREAD_ID}/waiting/w1`, (route) =>
      route.fulfill({
        json: { message: { content: waiting.text, mode: 'parallel', routing: 'manual', selectedAgents: ['grok'], quality: 'fast' } },
      }),
    );
    await line(page).getByRole('button', { name: 'Put it back' }).click();
    await expect(composer(page)).toHaveValue('And in English?');
    await expect(page.getByRole('button', { name: /^Mode: / })).toBeVisible();
    await expect(line(page)).toHaveCount(0);
  });
});
