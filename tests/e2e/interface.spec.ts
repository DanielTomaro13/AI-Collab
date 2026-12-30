import { expect, test, type Page } from '@playwright/test';
import {
  THREAD_ID,
  emit,
  emitAll,
  fakeMessage,
  fakeRun,
  fakeThread,
  finishedTeamConversation,
  openFake,
  teamConversation,
} from './fakes.js';
import { onlyHere, openList, titleIn } from './list.js';
import { expectSavedOnDevice } from './saved.js';

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const title = (page: Page) => page.locator('.top-bar-title');

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
}

/** Asks on the real server and returns the conversation's address once the answer is there. */
async function ask(page: Page, text: string): Promise<string> {
  await page.goto('/');
  await send(page, text);
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(composer(page)).toBeVisible();
  return new URL(page.url()).pathname;
}

/** The same, under a name that only this conversation has. */
async function askAs(page: Page, title: string): Promise<string> {
  const path = await ask(page, title);
  await page.request.patch(`/api${path.replace('/t/', '/threads/')}`, { data: { title } });
  return path;
}

test.describe('One conversation at a time', () => {
  test('a slow conversation does not replace the one opened after it', async ({ page }) => {
    const [apples, pears] = [onlyHere('First question about apples'), onlyHere('Second question about pears')];
    const slow = await askAs(page, apples);
    await askAs(page, pears);
    await page.goto('/');
    await page.route(`**/api${slow.replace('/t/', '/threads/')}`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.continue();
    });
    const answered = page.waitForResponse((r) => r.url().endsWith(slow.replace('/t/', '/threads/')));

    await titleIn(await openList(page), apples).click();
    await expect(page).toHaveURL(new RegExp(`${slow}$`));
    await expect(page.getByText('Loading the conversation…')).toBeVisible();
    await titleIn(await openList(page), pears).click();
    await expect(page.locator('.user-bubble')).toContainText('pears');
    await answered;
    await page.waitForTimeout(200);
    await expect(page.locator('.user-bubble')).toContainText('pears');
  });

  test('a conversation that cannot be loaded says so and can be tried again', async ({ page, request }) => {
    const created = await request.post('/api/threads', { data: { title: 'Not seen on this phone yet' } });
    const { thread } = (await created.json()) as { thread: { id: string } };
    const api = `**/api/threads/${thread.id}`;
    let reachable = false;
    let tries = 0;
    await page.route(api, (route) => {
      tries += 1;
      return reachable ? route.continue() : route.abort();
    });
    await page.goto(`/t/${thread.id}`);
    // The page tries once more by itself when its event stream opens
    await expect.poll(() => tries).toBeGreaterThan(1);
    await expect(page.getByRole('heading', { name: 'This conversation could not be loaded' })).toBeVisible();
    reachable = true;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
    await expect(title(page)).toHaveText('Not seen on this phone yet');
  });

  test('the header takes over a title that arrives later', async ({ page }) => {
    await openFake(page, teamConversation({ thread: fakeThread({ title: 'New Conversation' }) }));
    await expect(title(page)).toHaveText('New Conversation');
    await emit(page, 'thread.updated', { threadId: THREAD_ID, title: 'Opening the shop' });
    await expect(title(page)).toHaveText('Opening the shop');
  });

  test('a conversation that was just read is not listed as new', async ({ page, request }) => {
    const title = onlyHere('Is this marked as read?');
    const path = await askAs(page, title);
    const unread = async () => {
      const res = await request.get('/api/threads');
      const { threads } = (await res.json()) as { threads: Array<{ id: string; unreadCount: number }> };
      return threads.find((t) => path.endsWith(t.id))?.unreadCount;
    };
    await expect.poll(unread).toBe(0);
    await page.goto('/');
    const row = (await openList(page)).locator('.thread-item', { hasText: title });
    await expect(row).toBeVisible();
    await expect(row.locator('.unread-dot')).toHaveCount(0);
    await expect(row.getByText('New', { exact: true })).toHaveCount(0);
  });

  test('the number on the app icon counts conversations, as a notification does', async ({ page, request }) => {
    await page.addInitScript(() => {
      const page = window as unknown as { __badge: number };
      page.__badge = 0;
      Object.assign(navigator, {
        setAppBadge: async (n: number) => void (page.__badge = n),
        clearAppBadge: async () => void (page.__badge = 0),
      });
    });
    const { thread } = (await (await request.post('/api/threads', { data: {} })).json()) as { thread: { id: string } };
    await request.post(`/api/threads/${thread.id}/runs`, { data: { content: 'Nobody looks at this one' } });
    const unread = async () => {
      const { threads } = (await (await request.get('/api/threads')).json()) as {
        threads: Array<{ id: string; unreadCount: number; activeRunId: string | null }>;
      };
      const done = threads.some((t) => t.id === thread.id && t.unreadCount > 0 && !t.activeRunId);
      return done ? threads.filter((t) => t.unreadCount > 0).length : 0;
    };
    await expect.poll(unread).toBeGreaterThan(0);
    await page.goto('/');
    const badge = () => page.evaluate(() => (window as unknown as { __badge: number }).__badge);
    await expect.poll(badge).toBeGreaterThan(0);
    expect(await badge()).toBe(await unread());
  });
});

test.describe('Nothing typed gets lost', () => {
  test('the first message stays in the box when it could not be sent', async ({ page }) => {
    await page.route('**/api/threads/*/runs', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'INTERNAL_ERROR', message: 'The Mac is busy.', retryable: true } },
      }),
    );
    await page.goto('/');
    await send(page, 'A long and careful question');
    await expect(page.getByText('The Mac is busy.')).toBeVisible();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(composer(page)).toHaveValue('A long and careful question');
    await page.unroute('**/api/threads/*/runs');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page.locator('.user-bubble')).toContainText('A long and careful question');
    await expect(composer(page)).toHaveValue('');
  });

  test('a note stays when it could not be sent, and becomes the next message when the answer is done', async ({
    page,
  }) => {
    await openFake(page, teamConversation());
    const note = page.getByRole('textbox', { name: 'Note for the agents' });
    await note.fill('Mind the budget');
    await page.route('**/api/runs/*/interject', (route) => route.abort());
    await page.getByRole('button', { name: 'Send note' }).click();
    await expect(page.getByText(/Could not reach your Mac/)).toBeVisible();
    await expect(note).toHaveValue('Mind the budget');
    await emit(page, 'run.completed', { status: 'completed' });
    await expect(composer(page)).toHaveValue('Mind the budget');
  });
});

test.describe('Connection', () => {
  test('the start page notices when the connection goes and comes back', async ({ page, context }) => {
    await page.goto('/');
    await expect(page.locator('.conn-pill')).toHaveText('Connected');
    await context.setOffline(true);
    await expect(page.locator('.conn-pill')).toHaveText('Offline');
    await expect(page.getByText('No internet connection.')).toBeVisible();
    await context.setOffline(false);
    await expect(page.locator('.conn-pill')).toHaveText('Connected');
    await expect(page.getByText('No internet connection.')).toHaveCount(0);
  });

  test('an answer from before the connection was lost does not hide that it is gone', async ({
    page,
    context,
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let lists = 0;
    await page.route('**/api/threads', async (route) => {
      lists += 1;
      if (lists > 1) return route.continue();
      await held;
      await route.fulfill({ json: { threads: [] } });
    });
    await page.goto('/');
    await expect.poll(() => lists).toBeGreaterThan(0);
    await context.setOffline(true);
    await expect(page.locator('.conn-pill')).toHaveText('Offline');
    release();
    await page.waitForTimeout(300);
    await expect(page.locator('.conn-pill')).toHaveText('Offline');
  });

  test('a page opened without a connection signs in by itself when it is back', async ({ page }) => {
    await ask(page, 'Something to read offline');
    await expectSavedOnDevice(page);
    const network = (url: URL) => url.pathname.startsWith('/api/');
    await page.route(network, (route) => route.abort());
    await page.reload();
    await expect(page.locator('.status-banner')).toContainText('You see what was saved on this device.');
    await expect(page.locator('.user-bubble')).toContainText('Something to read offline');
    await page.unroute(network);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.locator('.status-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
    await send(page, 'And one more');
    await expect(page.locator('.user-bubble')).toHaveCount(2);
  });

  test('a conversation of which nothing is saved does not look like a new one', async ({ page }) => {
    await openFake(page, teamConversation({ runs: [], messages: [], workItems: [] }));
    await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
    await page.waitForTimeout(300);
    await page.route('**/api/**', (route) => route.abort());
    await page.reload();
    await expect(page.getByRole('heading', { name: 'This conversation could not be loaded' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Just ask' })).toHaveCount(0);
  });
});

test('a message about a failed change is readable while a sheet is open', async ({ page }) => {
  await page.route('**/api/access/*', (route) =>
    route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'It was not saved.' } } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Settings' }).click();
  await page.getByRole('tab', { name: 'Access' }).click();
  await page.getByRole('dialog').getByRole('switch', { disabled: false }).first().click();
  const message = page.getByText('It was not saved.');
  await expect(message).toBeVisible();
  const onTop = await message.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + 5, box.y + box.height / 2));
  });
  expect(onTop).toBe(true);
});

test('a failed answer says in words what happened, without codes or JSON', async ({ page }) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'parallel', status: 'failed', selectedAgents: ['claude'], finishedAt: Date.now() })],
      messages: [
        fakeMessage({
          id: 'failed',
          status: 'error',
          content: '',
          errorCode: 'CLI_SUBSCRIPTION_CAP',
          errorDetail: 'API Error: 429 {"type":"error","error":{"type":"limit","message":"Your plan is used up."}}',
        }),
      ],
    }),
  );
  const box = page.getByRole('alert');
  await expect(box).toContainText('Claude has reached its usage limit.');
  await expect(box).toContainText('API Error: 429: Your plan is used up.');
  expect(await page.locator('body').innerText()).not.toMatch(/[A-Z]+_[A-Z]+|\{"/);
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(1);
});

test('what is read out after a retry is how the retry went', async ({ page }) => {
  const run = fakeRun({ mode: 'parallel', selectedAgents: ['claude'] });
  const failed = fakeMessage({ id: 'failed', status: 'error', content: '', errorCode: 'CLI_TIMEOUT_STALL' });
  await openFake(page, teamConversation({ runs: [run], messages: [{ ...failed, status: 'streaming' }] }));
  const announced = page.locator('main > .sr-only[role="status"]');
  const finishedAt = Date.now();
  await emit(page, 'message.done', { message: failed });
  await emit(page, 'run.completed', { run: { ...run, status: 'failed', finishedAt } });
  await expect(announced).toHaveText('It did not work.');

  const retry = async (id: string, createdAt: number, status: 'completed' | 'error' | 'aborted') => {
    const message = fakeMessage({ id, status: 'streaming', content: '', createdAt });
    await emit(page, 'message.started', { message });
    await expect(announced).toHaveText('');
    await emit(page, 'message.done', { message: { ...message, status, content: 'Some text.' } });
  };
  await retry('second', finishedAt + 1000, 'error');
  await expect(announced).toHaveText('It did not work.');
  await retry('third', finishedAt + 2000, 'aborted');
  await expect(announced).toHaveText('Stopped.');
  await retry('fourth', finishedAt + 3000, 'completed');
  await expect(announced).toHaveText('The answer is ready.');
});

test('the answer of a retry takes the place of the one that failed', async ({ page }) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'parallel', status: 'failed', selectedAgents: ['claude'], finishedAt: Date.now() })],
      messages: [
        fakeMessage({ id: 'failed', status: 'error', content: '', errorCode: 'CLI_TIMEOUT_STALL' }),
      ],
    }),
  );
  await expect(page.getByRole('alert')).toHaveCount(1);
  await emit(page, 'message.done', {
    message: fakeMessage({ id: 'again', content: 'This time it worked.', createdAt: Date.now() + 1000 }),
  });
  await expect(page.getByText('This time it worked.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a finished team answer is shown from its top, without a hint that there is more', async ({ page }) => {
  const done = finishedTeamConversation();
  const final = done.messages[done.messages.length - 1]!;
  const long = { ...final, content: `## Launch plan\n\n${'One more paragraph.\n\n'.repeat(60)}` };
  const hint = page.getByRole('button', { name: /New text/ });
  await page.setViewportSize({ width: 390, height: 460 });
  await openFake(page, {
    ...done,
    runs: [{ ...done.runs[0]!, status: 'running', finishedAt: null }],
    messages: done.messages.slice(0, -1),
  });
  // The screen is too short for the work of the team, so the hint is there while they work.
  await expect(hint).toBeVisible();
  await emitAll(page, [
    { type: 'message.started', payload: { message: { ...long, content: '', status: 'streaming' } } },
    { type: 'message.done', payload: { message: long } },
    { type: 'run.completed', payload: { status: 'completed' } },
  ]);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeInViewport();
  await emit(page, 'message.done', { message: { ...long, id: 'more', kind: 'subtask', agentId: 'grok' } });
  await page.waitForTimeout(200);
  await expect(hint).toHaveCount(0);
});

test.describe('On a small phone', () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test('the start page begins at its top', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Just ask' })).toBeInViewport();
    await expect(page.locator('.empty-state-logo')).toBeInViewport({ ratio: 1 });
  });

  test('a row in a full sheet is as high as its text', async ({ page }) => {
    await page.route('**/api/access', (route) =>
      route.fulfill({
        json: {
          agents: [],
          projects: ['shop', 'blog', 'garden', 'taxes', 'music'].map((name) => ({ id: name, name, available: true, changes: false })),
        },
      }),
    );
    await page.goto('/');
    await page.locator('button.access-chip').click();
    await expect(page.getByRole('radio', { name: 'music' })).toBeAttached();
    const row = page.getByRole('switch', { name: 'Web search' });
    expect(await row.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
    const text = (await row.locator('.switch-row-text').boundingBox())!;
    const box = (await row.boundingBox())!;
    expect(text.y - box.y).toBeGreaterThanOrEqual(8);
  });

  test('every settings tab and the access choice are readable in full', async ({ page }) => {
    await page.goto('/');
    await page.locator('button.mode-pill-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: /Ask Selected/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
    const cut = (selector: string) =>
      page.locator(selector).evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).length);
    await expect(page.locator('.access-chip-label')).toHaveText('Chat only');
    expect(await cut('.access-chip-label')).toBe(0);

    await page.getByRole('button', { name: 'Open Settings' }).click();
    for (const name of ['General', 'Access', 'Phone & Devices', 'Shortcuts']) {
      await expect(page.getByRole('tab', { name })).toBeInViewport({ ratio: 1 });
      await page.getByRole('tab', { name }).click();
      expect(await cut('.settings-tabs .segmented-btn, dialog[open] .sheet-body')).toBe(0);
    }
  });
});

test('the rows of the open list stay where they are when another conversation has news', async ({ page }) => {
  const at = Date.now() - 60_000;
  const threads = ['Garden', 'Kitchen', 'Holidays'].map((title, i) => ({
    ...fakeThread({ id: `fake-${i}`, title, updatedAt: at - i * 1000 }),
    activeRunId: null,
    activeRunStatus: null as string | null,
    latestSeq: 1,
    unreadCount: 0,
    hasPendingDecision: false,
    changedFiles: 0,
    messageCount: 2,
  }));
  await page.route('**/api/threads', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { threads } }) : route.fallback(),
  );
  await openFake(page, teamConversation());
  const news = async (i: number) => {
    Object.assign(threads[i]!, { updatedAt: Date.now(), activeRunStatus: 'running' });
    await emit(page, 'thread.updated', { threadId: THREAD_ID, title: 'Plan the shop launch' });
  };
  const list = await openList(page);
  const titles = list.locator('.thread-item-title');
  // At first the Mac is asked what is new, and only then the rows find their places.
  await news(1);
  await expect(titles).toHaveText(['Kitchen', 'Garden', 'Holidays']);
  await page.waitForTimeout(800);
  await news(2);
  await expect(list.locator('.thread-item', { hasText: 'Holidays' })).toContainText('Running');
  await expect(titles).toHaveText(['Kitchen', 'Garden', 'Holidays']);

  await page.keyboard.press('Escape');
  await openList(page);
  await expect(titles).toHaveText(['Holidays', 'Kitchen', 'Garden']);
});

test('the closed list of conversations cannot take the keyboard focus', async ({ page }) => {
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'New conversation', exact: true })).toBeHidden();
  await openList(page);
  await expect(page.getByRole('button', { name: 'New conversation', exact: true })).toBeVisible();
});

test('the open list takes the focus, closes with Escape and gives the focus back', async ({ page }) => {
  await page.goto('/');
  await openList(page);
  await expect(page.getByRole('button', { name: 'Close conversations' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'New conversation', exact: true })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Open conversations' })).toBeFocused();
});
