import fs from 'node:fs';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { AccessOverview } from '../../src/shared/access.js';
import type { MessageRecord, RunRecord } from '../../src/shared/types.js';
import { emit, fakeMessage, fakeRun, openFake, teamConversation } from './fakes.js';

const PNG = fs.readFileSync('tests/e2e/fixtures/tiny.png');

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const bubbles = (page: Page) => page.locator('.user-bubble');
const openMenu = async (page: Page, nth = 0) => {
  await page.getByRole('button', { name: 'More for this message' }).nth(nth).click();
  return page.getByRole('dialog', { name: 'Your message' });
};

/** A conversation with one question that was asked with these choices and answered. */
async function askedConversation(
  request: APIRequestContext,
  input: Record<string, unknown>,
  choices: Record<string, unknown> = {},
): Promise<{ threadId: string; run: RunRecord }> {
  const created = await request.post('/api/threads', { data: { title: 'Asked before', ...choices } });
  const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
  const res = await request.post(`/api/threads/${threadId}/runs`, { data: input });
  const { run } = (await res.json()) as { run: RunRecord };
  await expect
    .poll(async () => {
      const { runs } = (await (await request.get(`/api/threads/${threadId}`)).json()) as {
        runs: RunRecord[];
      };
      return runs.find((r) => r.id === run.id)?.status;
    })
    .toMatch(/completed/);
  return { threadId, run };
}

const isRun = (path: string) => (r: { method(): string; url(): string }) =>
  r.method() === 'POST' && new URL(r.url()).pathname.endsWith(path);

test.describe('Trying again', () => {
  test('a stopped team offers it once, and shows the new run', async ({ page }) => {
    const stopped = fakeRun({ status: 'aborted', finishedAt: Date.now(), errorMessage: 'user_interrupt' });
    await openFake(page, teamConversation({ runs: [stopped] }));
    const button = page.getByRole('button', { name: 'Try again' });
    await expect(button).toBeVisible();
    await expect(page.getByText('Starts from the beginning, with the same question')).toBeVisible();

    await page.route('**/api/runs/*/again', (route) =>
      route.fulfill({ status: 202, json: { run: fakeRun({ id: 'second', startedAt: Date.now() }) } }),
    );
    const asked = page.waitForRequest(isRun('/again'));
    await button.click();
    expect(new URL((await asked).url()).pathname).toBe(`/api/runs/${stopped.id}/again`);
    await expect(button).toHaveCount(0);
  });

  test('it does not promise the web once no agent may use it any more', async ({ page }) => {
    const access = { web: true, projectId: null, projectName: null, agents: {} };
    const stopped = fakeRun({ status: 'failed', finishedAt: Date.now(), configSnapshot: { access } });
    await openFake(page, teamConversation({ runs: [stopped] }));
    const hint = page.locator('.try-again-hint');
    await expect(hint).toHaveText('Starts from the beginning, with the same question, agents and choices (Web).');

    await page.route('**/api/access', async (route) => {
      const overview = (await (await route.fetch()).json()) as AccessOverview;
      const agents = overview.agents.map((a) => ({ ...a, limit: { ...a.limit, web: false } }));
      await route.fulfill({ json: { ...overview, agents } });
    });
    await page.reload();
    await expect(hint).toHaveText('Starts from the beginning, with the same question, agents and choices.');
  });

  test('a stopped relay says that finished steps stay', async ({ page }) => {
    const step: MessageRecord = fakeMessage({ id: 'step-1', kind: 'relay_step', stepRoleLabel: 'Draft', content: 'One' });
    const conversation = teamConversation();
    await openFake(page, {
      ...conversation,
      runs: [fakeRun({ mode: 'relay', status: 'interrupted', finishedAt: Date.now() })],
      messages: [...conversation.messages, step],
    });
    await expect(page.getByText('Finished steps stay. The Relay goes on after them.')).toBeVisible();
    await emit(page, 'run.started', { run: fakeRun({ mode: 'relay', status: 'running' }) });
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  });
});

test.describe('The menu of a message that was sent', () => {
  test('puts text, pictures and choices back into the box', async ({ page, request }) => {
    const { threadId } = await askedConversation(
      request,
      {
        content: 'Which of these places is better?',
        mode: 'council',
        routing: 'manual',
        selectedAgents: ['claude', 'grok'],
        quality: 'deep',
        attachments: [
          { filename: 'street.png', mimeType: 'image/png', sizeBytes: PNG.length, dataBase64: PNG.toString('base64') },
        ],
      },
      { webAccess: true },
    );
    await request.patch(`/api/threads/${threadId}`, { data: { webAccess: false, defaultQuality: 'fast' } });
    await page.goto(`/t/${threadId}`);
    await expect(bubbles(page)).toHaveCount(1);
    await composer(page).fill('Something else that I had begun');

    await (await openMenu(page)).getByRole('button', { name: /Change and ask again/ }).click();
    await expect(composer(page)).toHaveValue('Which of these places is better?');
    await expect(page.locator('.attachment-chip')).toContainText('street.png');
    await expect(page.getByRole('button', { name: 'Mode: Work It Out, Quality: deep' })).toBeVisible();
    await expect(page.locator('.access-chip')).toContainText('Web');
    for (const [name, on] of [['Claude', 'true'], ['Grok', 'true'], ['Antigravity', 'false']] as const) {
      await expect(
        page.locator('.agent-picker-row').getByRole('button', { name: new RegExp(name) }),
      ).toHaveAttribute('aria-pressed', on);
    }

    // What was in the box is not lost.
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(composer(page)).toHaveValue('Something else that I had begun');
    await expect(page.locator('.attachment-chip')).toHaveCount(0);

    await (await openMenu(page)).getByRole('button', { name: /Change and ask again/ }).click();
    await expect(composer(page)).toHaveValue('Which of these places is better?');
    await composer(page).fill('Which of these places is cheaper?');
    const sent = page.waitForRequest(isRun('/runs'));
    await page.getByRole('button', { name: 'Send prompt' }).click();
    expect((await sent).postDataJSON()).toMatchObject({
      prompt: 'Which of these places is cheaper?',
      mode: 'council',
      quality: 'deep',
      selectedAgents: ['claude', 'grok'],
      attachments: [{ filename: 'street.png' }],
    });
    await expect(bubbles(page)).toHaveCount(2);
    await expect(bubbles(page).first()).toContainText('Which of these places is better?');
  });

  test('copies the text', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        value: (text: string) => Promise.resolve(void Object.assign(window, { copied: text })),
      });
    });
    await openFake(page, teamConversation({ runs: [fakeRun({ status: 'completed', finishedAt: Date.now() })] }));
    await (await openMenu(page)).getByRole('button', { name: 'Copy' }).click();
    await expect(page.getByText('Copied')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toContain('Write a launch plan');
  });

  test('asks another agent next to a single answer, and one agent alone after a team', async ({
    page,
    request,
  }) => {
    const single = await askedConversation(request, {
      content: 'What is a good name for a bakery?',
      mode: 'parallel',
      routing: 'manual',
      selectedAgents: ['claude'],
    });
    await page.goto(`/t/${single.threadId}`);
    const menu = await openMenu(page);
    await expect(menu.getByRole('group', { name: 'Ask another agent' }).getByRole('button', { name: 'Claude' })).toHaveCount(0);
    await menu.getByRole('button', { name: 'Grok' }).click();
    await expect(page.locator('.message-card').filter({ hasText: 'Grok' })).toBeVisible();
    await expect(bubbles(page)).toHaveCount(1);

    const team = await askedConversation(request, {
      content: '@claude @grok Plan the opening of a bakery',
      mode: 'council',
      routing: 'manual',
      selectedAgents: ['claude', 'grok'],
    });
    await page.goto(`/t/${team.threadId}`);
    await (await openMenu(page)).getByRole('button', { name: 'Grok' }).click();
    await expect(bubbles(page)).toHaveCount(2);
    await expect(bubbles(page).last().locator('.user-bubble-meta')).toHaveText(/Ask Selected.*Grok$/);
  });

  test('asks nothing while an answer is being written', async ({ page }) => {
    await openFake(page, teamConversation());
    const menu = await openMenu(page);
    await expect(menu.getByRole('button', { name: /Change and ask again/ })).toBeDisabled();
    await expect(menu.getByRole('button', { name: 'Grok' })).toBeDisabled();
    await expect(menu.getByRole('button', { name: 'Copy' })).toBeEnabled();
    await expect(menu.getByText('You can ask again when it is done.')).toBeVisible();
  });
});
