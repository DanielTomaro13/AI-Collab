import { expect, test, type Page } from '@playwright/test';
import type { MessageRecord } from '../../src/shared/types.js';
import { emit, fakeMessage, fakeRun, fakeThread, openFake, teamConversation } from './fakes.js';
import { fakeWorkApi, fakeWorkload } from './work-fakes.js';

/** Data the page cannot draw must not take the rest of the page with it. */

const broken = (overrides: Partial<MessageRecord>) =>
  fakeMessage({ kind: 'critique', parsedVerdictJson: '{"stance":"kept","top_risk":{"not":"a text"}}', ...overrides });

const conversation = (second: MessageRecord) =>
  teamConversation({
    thread: fakeThread({ defaultMode: 'parallel' }),
    runs: [
      fakeRun({ mode: 'parallel', status: 'completed', selectedAgents: ['claude'], startedAt: 1000 }),
      fakeRun({ id: 'run-2', triggerMsgId: 'prompt-2', mode: 'parallel', status: 'completed', selectedAgents: ['claude'], startedAt: 5000 }),
    ],
    messages: [
      ...teamConversation().messages.map((m) => ({ ...m, createdAt: 1000 })),
      fakeMessage({ id: 'a-1', content: 'The first answer.', thinking: null as unknown as string, createdAt: 2000 }),
      fakeMessage({ id: 'prompt-2', runId: 'run-2', role: 'user', kind: 'prompt', agentId: null, content: 'And the second?', createdAt: 5000 }),
      second,
    ],
  });

const box = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

test('one answer that cannot be shown leaves the others readable', async ({ page }) => {
  const second = { id: 'a-2', runId: 'run-2', createdAt: 6000 };
  await openFake(page, conversation(broken(second)));
  await expect(page.getByText('The first answer.')).toBeVisible();
  await expect(page.getByText('And the second?')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('This answer could not be shown.');
  await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible();
  await box(page).fill('Still works');

  // The whole text arrives after all.
  await emit(page, 'message.done', { message: fakeMessage({ ...second, content: 'The second answer.' }) });
  await expect(page.getByText('The second answer.')).toBeVisible();
  await expect(page.getByText('could not be shown')).toHaveCount(0);
});

test('a conversation that cannot be shown leaves the way to the others open', async ({ page }) => {
  const whole = conversation(fakeMessage({ id: 'a-2', runId: 'run-2', createdAt: 6000 }));
  await openFake(page, { ...whole, attachments: [null] } as typeof whole);
  await expect(page.getByRole('heading', { name: 'This conversation could not be shown' })).toBeVisible();
  await page.getByRole('button', { name: 'Open conversations' }).click();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
});

test('a panel that cannot be shown can be closed', async ({ page }) => {
  await openFake(page, conversation(fakeMessage({ id: 'a-2', runId: 'run-2', content: 'The second answer.', createdAt: 6000 })));
  await fakeWorkApi(page, () => ({ ...fakeWorkload(7), now: [{} as never] }));
  await page.getByRole('button', { name: /^Who does what/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Who does what' });
  await expect(sheet.getByRole('alert')).toContainText('This could not be shown.');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText('The second answer.')).toBeVisible();
});

test('when nothing can be shown, the page says so and offers a way out', async ({ page }) => {
  await openFake(page, { ...conversation(broken({ id: 'a-2', runId: 'run-2' })), thread: { ...fakeThread(), briefMd: 7 as unknown as string } });
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible();
  await page.getByRole('link', { name: 'Start a new conversation' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
});
