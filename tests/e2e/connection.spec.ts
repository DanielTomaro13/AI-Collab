import { expect, test, type Page, type Route } from '@playwright/test';
import path from 'node:path';
import { openAis } from './ais.js';
import { emit, fakeMessage, fakeRun, openFake, teamConversation } from './fakes.js';
import { onlyHere, openList, titleIn } from './list.js';
import { expectSavedOnDevice } from './saved.js';
import { json, startProxy, type Proxy } from './servers.js';

const TINY_PNG = path.resolve('tests/e2e/fixtures/tiny.png');
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
}

/** Asks on the real server, waits for the answer and names the conversation after the question. */
async function ask(page: Page, text: string, url = '/'): Promise<string> {
  await page.goto(url);
  await send(page, text);
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(composer(page)).toBeVisible();
  const id = new URL(page.url()).pathname.replace('/t/', '');
  await page.request.patch(`/api/threads/${id}`, { data: { title: text } });
  return id;
}

async function openConversation(page: Page, text: string): Promise<void> {
  await titleIn(await openList(page), text).click();
  await expect(page.locator('.user-bubble').first()).toContainText(text);
}

/** Lets the server do the work but never delivers its answer. */
async function loseAnswer(route: Route): Promise<void> {
  await route.fetch();
  await route.abort('connectionreset');
}

test.describe('Sending', () => {
  test('a message on its way does not touch the conversation opened meanwhile', async ({ page }) => {
    const [pears, apples] = [onlyHere('Where do pears grow'), onlyHere('Where do apples grow')];
    await ask(page, pears);
    await ask(page, apples);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/threads/*/runs', async (route) => {
      await held;
      await route.continue();
    });
    await send(page, 'And plums');
    await openConversation(page, pears);
    await composer(page).fill('Half a thought');
    const answered = page.waitForResponse('**/api/threads/*/runs');
    release();
    await answered;
    await page.waitForTimeout(300);
    await expect(composer(page)).toHaveValue('Half a thought');
    await expect(page.locator('.user-bubble')).toHaveCount(1);
    await openConversation(page, apples);
    await expect(page.locator('.user-bubble')).toHaveCount(2);
    await expect(composer(page)).toHaveValue('');
  });

  test('text that is entered while the Mac answers is not lost', async ({ page }) => {
    await page.goto('/');
    await composer(page).click();
    let answers = 0;
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === '/api/threads') answers += 1;
    });
    await page.evaluate(() => {
      setInterval(() => document.dispatchEvent(new Event('visibilitychange')), 25);
    });
    // As from dictation: without the keys being pressed
    const text = 'All of this has to arrive. '.repeat(6).trim();
    for (const letter of text) await page.keyboard.insertText(letter);
    await expect(composer(page)).toHaveValue(text);
    expect(answers).toBeGreaterThan(5);
  });

  test('the box is free while a message is on its way, and nothing is lost if it fails', async ({
    page,
  }) => {
    await ask(page, 'Where do apples grow');
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/threads/*/runs', async (route) => {
      await held;
      await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'It broke.' } } });
    });
    await send(page, 'And plums');
    await expect(composer(page)).toHaveValue('');
    await composer(page).fill('And cherries');
    release();
    await expect(page.getByText('It broke.')).toBeVisible();
    await expect(composer(page)).toHaveValue('And plums\n\nAnd cherries');
  });

  test('a message whose reply was lost is sent again without a second answer', async ({ page }) => {
    await page.goto('/');
    let tries = 0;
    await page.route('**/api/threads/*/runs', async (route) => {
      tries += 1;
      if (tries === 1) await loseAnswer(route);
      else await route.continue();
    });
    await send(page, 'Only once please');
    await expect.poll(() => tries).toBe(2);
    await expect(page.locator('.message-card-footer')).toHaveCount(1);
    await expect(composer(page)).toHaveValue('');
    await page.reload();
    await expect(page.locator('.user-bubble')).toHaveCount(1);
  });

  test('the dots follow when no agent was ready after all', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.readiness-pill .chip-status-dot.ready').first()).toBeVisible();
    await page.route('**/api/threads/*/runs', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'No agent is ready.' } },
      }),
    );
    await page.route('**/api/providers/health', async (route) => {
      const { providers } = (await (await route.fetch()).json()) as { providers: object[] };
      await route.fulfill({ json: { providers: providers.map((p) => ({ ...p, ready: false })) } });
    });
    await send(page, 'Hello');
    await expect(page.locator('.composer-provider-warning')).toContainText('No agent is ready.');
    await expect(composer(page)).toHaveValue('Hello');
  });

  test('a picture waits in the conversation it was added to', async ({ page }) => {
    const [pears, apples] = [onlyHere('Where do pears grow'), onlyHere('Where do apples grow')];
    await ask(page, pears);
    await ask(page, apples);
    await page.locator('input.hidden-file-input').setInputFiles(TINY_PNG);
    await expect(page.locator('.attachment-chip')).toBeVisible();
    await openConversation(page, pears);
    await expect(page.locator('.attachment-chip')).toHaveCount(0);
    await openConversation(page, apples);
    await expect(page.locator('.attachment-chip')).toBeVisible();
  });
});

test.describe('Deleting', () => {
  const row = (page: Page, text: string) => page.locator('.thread-item', { hasText: text });

  async function remove(page: Page, text: string): Promise<void> {
    await row(page, text).getByRole('button', { name: 'Delete conversation' }).click();
    await expect(row(page, text)).toHaveCount(0);
  }

  test('a deleted conversation stays away, and Undo brings it back once', async ({ page }) => {
    const text = `Forget this ${Date.now()}`;
    await ask(page, text);
    await openList(page);
    await remove(page, text);
    const listed = page.waitForResponse('**/api/threads');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await listed;
    await page.waitForTimeout(200);
    await expect(row(page, text)).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(row(page, text)).toHaveCount(1);
  });

  test('closing the app does not bring a deleted conversation back', async ({ page, request }) => {
    const text = `Forget that ${Date.now()}`;
    const id = await ask(page, text);
    await openList(page);
    await remove(page, text);
    await page.goto('about:blank');
    await expect.poll(async () => (await request.get(`/api/threads/${id}`)).status()).toBe(404);
  });
});

test.describe('Room Brief', () => {
  const box = (page: Page) => page.getByRole('textbox', { name: 'Room Brief' });
  const open = (page: Page) => page.getByRole('button', { name: 'Open Room Brief' }).click();

  test('text that could not be saved is still there', async ({ page }) => {
    await ask(page, 'Where do apples grow');
    await open(page);
    await box(page).fill('Only organic apples');
    await page.route('**/api/threads/*/brief', (route) => route.abort());
    await page.getByRole('button', { name: 'Save Brief' }).click();
    await expect(page.getByText(/Could not reach your Mac/)).toBeVisible();
    await expect(box(page)).toHaveValue('Only organic apples');

    await page.keyboard.press('Escape');
    await expect(box(page)).toBeHidden();
    await page.reload();
    await open(page);
    await expect(box(page)).toHaveValue('Only organic apples');
    await expect(page.getByText('Not saved yet.')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await open(page);
    await expect(box(page)).toHaveValue('');
  });

  test('undoing an addition only concerns the conversation it was made in', async ({ page }) => {
    const [pears, apples] = [onlyHere('Where do pears grow'), onlyHere('Where do apples grow')];
    await ask(page, pears);
    await ask(page, apples);
    await open(page);
    await box(page).fill('Only organic apples');
    await page.getByRole('button', { name: 'Save Brief' }).click();
    await expect(box(page)).toBeHidden();
    await openConversation(page, pears);
    await open(page);
    await expect(page.getByRole('button', { name: 'Undo the last addition' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await openConversation(page, apples);
    await open(page);
    await page.getByRole('button', { name: 'Undo the last addition' }).click();
    await expect(box(page)).toHaveValue('');
  });
});

test.describe('Without the Mac', () => {
  let proxy: Proxy;
  test.beforeEach(async ({ baseURL }) => {
    proxy = await startProxy(baseURL!);
  });
  test.afterEach(async () => {
    await proxy.stop();
  });

  const api =
    (instead: ReturnType<Proxy['instead']>): Proxy['instead'] =>
    (path) =>
      path.startsWith('/api/') ? instead : null;

  async function signOut(page: Page, accessEnded: string): Promise<void> {
    const refused = json(401, { error: { code: 'AUTH_UNPAIRED', message: 'Pair this device first.' } });
    proxy.instead = (path) =>
      path === '/api/auth/status' ? json(200, { authenticated: false, accessEnded }) : api(refused)(path);
    // The app asks for the conversations again. It may have noticed by itself before that.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByRole('heading', { name: 'Connect this device' })).toBeVisible();
  }

  test('a Mac that never answers does not keep the saved conversations away', async ({ page }) => {
    await ask(page, 'Something to read on the train', proxy.url);
    await expect(page.locator('.message-card .markdown-body')).toContainText('Claude');
    await expectSavedOnDevice(page);
    proxy.instead = api('hang');
    await page.reload();
    await expect(page.locator('.user-bubble')).toContainText('on the train', { timeout: 5000 });
    // The answer came after the conversation was opened, and is here as well.
    await expect(page.locator('.message-card .markdown-body')).toContainText('Claude');
    await expect(page.getByRole('button', { name: 'Stop the answer' })).toHaveCount(0);
    await expect(page.locator('.status-banner')).toContainText('Your Mac cannot be reached', {
      timeout: 12_000,
    });
    await composer(page).fill('For later');
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeDisabled();
    proxy.instead = () => null;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('.status-banner')).toHaveCount(0);
    await expect(composer(page)).toHaveValue('For later');
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeEnabled();
  });

  test('a device that was signed out shows the sign-in and keeps no conversations', async ({
    page,
  }) => {
    const id = await ask(page, 'Not for everyone', proxy.url);
    await page.goto(proxy.url);
    await expect(composer(page)).toBeVisible();
    await composer(page).fill('Still my text');
    await signOut(page, 'expired');
    await expect(page.getByText('This device was signed out')).toBeVisible();
    await expect(page.getByText(/What you had not sent yet is back/)).toBeVisible();

    proxy.instead = api('drop');
    await page.goto(`${proxy.url}/t/${id}`);
    await expect(page.getByRole('heading', { name: 'Your Mac cannot be reached' })).toBeVisible();
    await expect(page.getByText('Not for everyone')).toHaveCount(0);

    proxy.instead = () => null;
    await page.goto(proxy.url);
    await expect(composer(page)).toHaveValue('Still my text');
  });

  test('an answer that was cut off by a restart does not go on for ever', async ({ page }) => {
    const answer = (status: 'streaming' | 'interrupted') =>
      fakeMessage({ id: 'answer', content: 'Half an answer', status });
    const conversation = teamConversation({
      runs: [fakeRun({ mode: 'parallel', selectedAgents: ['claude'] })],
      messages: [answer('streaming')],
    });
    await openFake(page, conversation);
    await expect(page.getByText('Writing…')).toBeVisible();

    conversation.runs = [{ ...conversation.runs[0]!, status: 'interrupted', finishedAt: Date.now() }];
    conversation.messages = [answer('interrupted')];
    await emit(page, 'run.interrupted', { reason: 'server_restart' });
    await expect(page.getByText('Interrupted', { exact: true })).toBeVisible();
    await expect(page.getByText('Writing…')).toHaveCount(0);
    await expect(composer(page)).toBeVisible();

    const again = fakeMessage({ id: 'again', content: 'The whole answer', createdAt: Date.now() + 1000 });
    await emit(page, 'message.done', { message: again });
    await expect(page.getByText('The whole answer')).toBeVisible();
    await expect(page.getByText('Half an answer')).toHaveCount(0);
  });

  test('a device that was removed also forgets what was not sent', async ({ page }) => {
    await ask(page, 'Not for everyone', proxy.url);
    await composer(page).fill('A thought');
    await page.getByRole('button', { name: 'Open Room Brief' }).click();
    await page.getByRole('textbox', { name: 'Room Brief' }).fill('A plan');
    await page.keyboard.press('Escape');
    const unsent = () =>
      page.evaluate(() => Object.keys(localStorage).filter((key) => /draft|brief/.test(key)));
    expect(await unsent()).toHaveLength(2);
    // The answer has no header that makes the browser clean up, as Safari may not do that.
    await signOut(page, 'revoked');
    await expect(page.getByText('This device was removed')).toBeVisible();
    await expect.poll(unsent).toEqual([]);

    proxy.instead = () => null;
    await page.reload();
    await expect(composer(page)).toHaveValue('');
  });

  test('neither settings nor Your AIs take a failed look for an empty one', async ({ page }) => {
    await page.goto(proxy.url);
    await expect(composer(page)).toBeVisible();
    const sheet = page.locator('dialog[aria-labelledby="settings-sheet-title"]');
    const failed = sheet.getByText('Could not get this list from your Mac.');
    const ais = await openAis(page);
    await expect(ais.getByRole('button', { name: /^Claude\. Ready/ })).toBeVisible();
    proxy.instead = api('drop');
    await ais.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('Could not reach your Mac, so nothing was checked.')).toBeVisible();
    await expect(page.getByText('Checked again')).toHaveCount(0);
    // From then on nothing is said about them that may not be true any more.
    await expect(ais.getByText('Your Mac cannot be reached. This is shown again when it is back.')).toBeVisible();
    await expect(ais.getByRole('button', { name: 'Claude', exact: true })).toBeVisible();
    await ais.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Settings' }).click();
    await sheet.getByRole('tab', { name: 'Phone & Devices' }).click();
    await expect(failed).toBeVisible();
    await expect(sheet.getByText('Connected devices', { exact: true })).toBeVisible();
    await expect(sheet.getByText('No device is connected.')).toHaveCount(0);
    await sheet.getByRole('tab', { name: 'Shortcuts' }).click();
    await expect(failed).toBeVisible();
    await expect(sheet.getByText('There are no keys yet.')).toHaveCount(0);

    proxy.instead = () => null;
    await sheet.getByRole('button', { name: 'Try again' }).click();
    await expect(sheet.getByText('Keys (0)')).toBeVisible();
    await expect(sheet.getByText('There are no keys yet.')).toBeVisible();
    await sheet.getByRole('tab', { name: 'Phone & Devices' }).click();
    await expect(sheet.getByText('Connected devices (0)')).toBeVisible();
    await sheet.getByRole('button', { name: 'Close settings' }).click();
    await openAis(page);
    await ais.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('Checked again')).toBeVisible();
  });

  test('a star only counts when the Mac has saved it', async ({ page }) => {
    await ask(page, 'Where do swifts sleep', proxy.url);
    const star = page.getByRole('button', { name: 'Mark with a star' });
    const starred = page.getByRole('button', { name: 'Remove the star' });
    const counts = page.getByText('From now on the agents prefer this answer to the others.');
    proxy.instead = (path) => (path.endsWith('/star') ? 'drop' : null);
    await star.click();
    await expect(page.getByText('Could not save that. Nothing was changed.')).toBeVisible();
    await expect(star).toBeVisible();
    await expect(counts).toHaveCount(0);

    proxy.instead = () => null;
    await star.click();
    await expect(counts).toBeVisible();
    await page.reload();
    await expect(starred).toBeVisible();
  });

  test('loading again starts a new stream where the loaded text ends', async ({ page }) => {
    const answer = (content: string, status: 'streaming' | 'completed') =>
      fakeMessage({ id: 'answer', content, status });
    const conversation = teamConversation({
      runs: [fakeRun({ mode: 'parallel', selectedAgents: ['claude'] })],
      messages: [answer('Start', 'streaming')],
    });
    await openFake(page, conversation);
    await expect(page.getByText('Start', { exact: true })).toBeVisible();
    await emit(page, 'message.delta', { messageId: 'answer', text: ' and more' });
    await expect(page.getByText('Start and more')).toBeVisible();

    // The server lost track of what this page knows, so the page loads everything again.
    const stream = await page.evaluateHandle(() => (window as unknown as { __events: object }).__events);
    const isSame = () =>
      page.evaluate((old) => (window as unknown as { __events: object }).__events === old, stream);
    conversation.messages = [answer('Start and more, complete', 'streaming')];
    await emit(page, 'sync_required', {});
    await expect(page.getByText('Start and more, complete')).toBeVisible();
    await expect.poll(isSame).toBe(false);
    await emit(page, 'message.delta', { messageId: 'answer', text: ' at last' });
    await expect(page.getByText('Start and more, complete at last')).toBeVisible();
  });
});
