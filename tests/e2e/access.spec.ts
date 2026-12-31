import { expect, test, type Locator, type Page } from '@playwright/test';
import type { AccessOverview } from '../../src/shared/access.js';
import type { ProviderHealth } from '../../src/shared/types.js';
import { aiRow, aisSheet, openAi, openAis } from './ais.js';
import { THREAD_ID, emit, fakeMessage, fakeRun, openFake, teamConversation } from './fakes.js';

const chip = (page: Page) => page.locator('button.access-chip');
const accessSheet = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });

async function openAccess(page: Page): Promise<Locator> {
  await chip(page).click();
  await expect(accessSheet(page)).toBeVisible();
  return accessSheet(page);
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Message prompt' }).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
}

/** A conversation with one finished answer, on the real server. */
async function startConversation(page: Page): Promise<void> {
  await page.goto('/');
  const started = page.waitForResponse((r) => r.url().endsWith('/runs') && r.request().method() === 'POST');
  await send(page, 'Hello');
  await started;
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
}

const OVERVIEW: AccessOverview = {
  agents: [
    agent('claude', true, true),
    agent('grok', false, true),
    agent('codex', true, false),
    agent('antigravity', false, false),
  ],
  projects: [
    { id: 'shop-id', name: 'shop', available: true, changes: false },
    { id: 'old-id', name: 'old site', available: false, changes: false },
  ],
};

function agent(
  provider: AccessOverview['agents'][number]['provider'],
  allowed: boolean,
  supported: boolean,
): AccessOverview['agents'][number] {
  return {
    provider,
    limit: { web: allowed, files: allowed, changes: false },
    supported: { web: supported, files: supported, changes: false },
  };
}

test.describe('What agents may use', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/usage**', (route) => route.fulfill({ json: { providers: [] } }));
  });

  test('a new conversation starts with chat only, and a choice made before the first message counts', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(chip(page)).toHaveText('Chat only');

    const sheet = await openAccess(page);
    await sheet.getByRole('switch', { name: /Web search/ }).click();
    await expect(sheet.getByRole('switch', { name: /Web search/ })).toBeChecked();
    await expect(sheet.getByText('Changes count from your next message.')).toBeVisible();
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(chip(page)).toHaveText('Web');
    await expect(chip(page)).toBeFocused();

    const created = page.waitForRequest((r) => r.url().endsWith('/api/threads') && r.method() === 'POST');
    const started = page.waitForResponse((r) => r.url().endsWith('/runs') && r.request().method() === 'POST');
    await send(page, 'What is new in shop software?');
    expect((await created).postDataJSON()).toMatchObject({
      webAccess: true,
      workspaceId: null,
      planCheck: 'deep',
    });
    await started;
    await expect(page.locator('.message-card-footer')).toBeVisible();
    await expect(chip(page)).toHaveText('Web');
    await page.reload();
    await expect(chip(page)).toHaveText('Web');

    // The next new conversation does not take it over.
    await page.goto('/');
    await expect(chip(page)).toHaveText('Chat only');
  });

  test('a change in a conversation is saved before the next message goes out', async ({ page }) => {
    await startConversation(page);

    const order: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/threads/*', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await held;
      order.push(`save ${JSON.stringify(route.request().postDataJSON())}`);
      return route.fallback();
    });
    await page.route('**/api/threads/*/runs', (route) => {
      order.push('send');
      return route.fallback();
    });

    const sheet = await openAccess(page);
    await sheet.getByRole('switch', { name: /Web search/ }).click();
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(chip(page)).toHaveText('Web');
    await send(page, 'And now with the web');
    await page.waitForTimeout(300);
    expect(order).toEqual([]);
    release();
    await expect.poll(() => order).toEqual(['save {"webAccess":true}', 'send']);
  });

  test('a change that cannot be saved is undone and holds back the message', async ({ page }) => {
    await startConversation(page);
    let answerNow = () => {};
    const sendPressed = new Promise<void>((resolve) => (answerNow = resolve));
    await page.route('**/api/threads/*', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await sendPressed;
      return route.fulfill({ status: 500, json: { error: { message: 'No' } } });
    });
    let sent = false;
    await page.route('**/api/threads/*/runs', (route) => {
      sent = true;
      return route.fallback();
    });

    const sheet = await openAccess(page);
    await sheet.getByRole('switch', { name: /Web search/ }).click();
    await sheet.getByRole('button', { name: 'Done' }).click();
    await send(page, 'And now with the web');
    answerNow();
    await expect(page.getByText('Could not save that. Nothing was changed.')).toBeVisible();
    await expect(chip(page)).toHaveText('Chat only');
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue(
      'And now with the web',
    );
    expect(sent).toBe(false);
  });

  test('the sheet lists folders and says what each agent gets and why not', async ({ page }) => {
    await page.route('**/api/access', (route) => route.fulfill({ json: OVERVIEW }));
    await page.goto('/');
    const sheet = await openAccess(page);
    await expect(sheet.getByRole('radio', { name: 'None' })).toBeChecked();
    await expect(sheet.getByRole('radio', { name: /old site/ })).toBeDisabled();

    await sheet.getByRole('radio', { name: 'shop' }).check();
    await expect(chip(page)).toHaveText('Reads: shop');
    await expect(sheet.getByText(/text from files could end up in searches/)).toBeHidden();
    await sheet.getByRole('switch', { name: /Web search/ }).click();
    await expect(chip(page)).toHaveText('Web + shop');
    await expect(sheet.getByText(/text from files could end up in searches/)).toBeVisible();

    const states = sheet.getByRole('region', { name: 'What each agent gets' });
    const of = (name: string) => states.getByRole('listitem').filter({ hasText: name });
    await expect(of('Claude')).toContainText('Web search: yes');
    await expect(of('Claude')).toContainText('Files: yes');
    await expect(of('Grok')).toContainText('Web search: Off under Your AIs');
    await expect(of('ChatGPT')).toContainText('Files: Not possible with this connection');
  });

  test('the owner sets limits per agent under Your AIs, and the conversation shows them', async ({
    page,
  }) => {
    await page.goto('/');
    let sheet = await openAccess(page);
    await sheet.getByRole('switch', { name: /Web search/ }).click();
    const grok = sheet.getByRole('listitem').filter({ hasText: 'Grok' });
    await expect(grok).toContainText('Web search: yes');
    await sheet.getByRole('button', { name: 'Change this under Your AIs' }).click();
    await expect(sheet).toBeHidden();

    const ais = aisSheet(page);
    await expect(ais.getByText('npm run projects -- add <folder>')).toBeVisible();
    await openAi(page, 'Grok');
    await expect(ais.getByText('Agents never run commands on your Mac. Only the app writes to your folder, and only after your yes.')).toBeVisible();
    const limit = ais.getByRole('switch', { name: 'Grok: Web search' });
    try {
      await expect(limit).toBeChecked();
      await limit.click();
      await expect(limit).not.toBeChecked();
      await ais.getByRole('button', { name: 'Close' }).click();
      await expect(ais).toBeHidden();
      sheet = await openAccess(page);
      await expect(sheet.getByRole('listitem').filter({ hasText: 'Grok' })).toContainText(
        'Web search: Off under Your AIs',
      );
    } finally {
      await page.request.put('/api/access/grok', {
        data: { web: true },
        headers: { Origin: new URL(page.url()).origin },
      });
    }
  });

  test('a limit that an agent cannot use is switched off with a reason', async ({ page }) => {
    await page.route('**/api/access', (route) => route.fulfill({ json: OVERVIEW }));
    await page.goto('/');
    const sheet = await openAccess(page);
    await sheet.getByRole('button', { name: 'Change this under Your AIs' }).click();
    await expect(aisSheet(page).getByText('old site')).toBeVisible();
    const chatgpt = await openAi(page, 'ChatGPT');
    await expect(chatgpt.getByRole('switch', { name: /Web search/ })).toBeDisabled();
    await expect(chatgpt.getByText('Not possible with this connection')).toHaveCount(3);
  });
});

test.describe('What an answer used', () => {
  test('shows searches, files, refusals and safe sources, and loads nothing from them', async ({
    page,
  }) => {
    const outside: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith('http://127.0.0.1')) outside.push(r.url());
    });
    await openFake(
      page,
      teamConversation({
        runs: [fakeRun({ mode: 'parallel', status: 'completed', finishedAt: Date.now() })],
        messages: [
          fakeMessage({
            id: 'answer',
            content: 'The shipping price is too high.',
            activity: [
              { kind: 'web_search', detail: 'shipping prices', outcome: 'used' },
              { kind: 'read_file', detail: 'docs/prices.md', outcome: 'used' },
              { kind: 'read_file', detail: 'docs/costs.md', outcome: 'used' },
              { kind: 'read_file', detail: '.env', outcome: 'refused' },
            ],
            citations: [
              { url: 'https://www.example.com/shipping', title: 'Shipping compared' },
              { url: 'https://example.org/' },
              { url: 'javascript:alert(1)', title: 'Click me' },
              { url: 'data:text/html,hello', title: 'Or me' },
              { url: 'https://shop.example@example.net/', title: 'Looks like a shop' },
            ],
          }),
        ],
      }),
    );

    const card = page.locator('article.message-card');
    await expect(card.getByText('Searched: shipping prices')).toBeVisible();
    await expect(card.getByText('Tried to read a file: .env. This was not allowed.')).toBeVisible();
    await expect(card.getByText('docs/prices.md')).toBeHidden();
    await card.getByText('Read 2 files').click();
    await expect(card.getByText('docs/prices.md')).toBeVisible();

    const sources = card.getByRole('region', { name: 'Sources' });
    await expect(sources.getByRole('link')).toHaveCount(3);
    const hrefs = await sources
      .getByRole('link')
      .evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    expect(hrefs).toEqual([
      'https://www.example.com/shipping',
      'https://example.org/',
      'https://example.net/',
    ]);
    for (const link of await sources.getByRole('link').all()) {
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(link).toHaveAttribute('target', '_blank');
    }
    await expect(sources.getByRole('link', { name: 'Shipping compared' })).toContainText('example.com');
    await expect(sources.getByRole('link', { name: 'Looks like a shop' })).toContainText('example.net');
    await expect(sources.locator('img')).toHaveCount(0);
    expect(outside).toEqual([]);
  });

  test('says what an agent is looking up while it answers', async ({ page }) => {
    await openFake(
      page,
      teamConversation({
        runs: [fakeRun({ mode: 'parallel' })],
        messages: [fakeMessage({ id: 'answer', status: 'streaming' })],
      }),
    );
    const card = page.locator('article.message-card');
    await expect(card.getByText('Thinking…')).toBeVisible();
    await emit(page, 'message.activity', {
      messageId: 'answer',
      agentId: 'claude',
      activity: { kind: 'web_search', detail: 'shipping prices', outcome: 'used' },
    });
    await expect(card.getByText('Searching: shipping prices')).toBeVisible();
    await emit(page, 'message.activity', {
      messageId: 'answer',
      agentId: 'claude',
      citation: { url: 'https://example.com/a', title: 'Shipping compared' },
    });
    await expect(card.getByRole('link', { name: 'Shipping compared' })).toBeVisible();
  });
});

test.describe('Agents and their limits', () => {
  const health = (missing: ProviderHealth['provider'][]) =>
    (['antigravity', 'claude', 'grok', 'codex'] as const).map((provider) => ({
      provider,
      enabled: true,
      transport: 'cli',
      ready: !missing.includes(provider),
      authStatus: missing.includes(provider) ? 'missing' : 'ok',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: false,
      capabilities: {
        supportsImages: true,
        supportsJsonSchema: true,
        models: { fast: 'a', deep: 'b' },
      },
      lastCheckedAt: Date.now(),
      detail: missing.includes(provider) ? 'Command not found.' : 'Ready',
    }));

  test('an agent that is not set up is only named under Your AIs, with how to add it', async ({
    page,
  }) => {
    await page.route('**/api/providers/health**', (route) =>
      route.fulfill({ json: { providers: health(['codex']) } }),
    );
    await page.route('**/api/usage**', (route) => route.fulfill({ json: { providers: [] } }));
    await page.goto('/');
    await expect(page.locator('.feed-container, main').getByText('Grok', { exact: true }).first()).toBeVisible();
    await expect(page.locator('.main-pane').getByText('ChatGPT')).toHaveCount(0);
    await page.locator('button.mode-pill-btn').click();
    const mode = page.locator('dialog[aria-labelledby="mode-sheet-title"]');
    await expect(mode.getByText('Pick Antigravity, Claude or Grok')).toBeVisible();
    await mode.getByRole('button', { name: /^Relay/ }).click();
    await expect(mode.getByRole('combobox', { name: 'Step 1 agent' }).locator('option')).toHaveText([
      'Antigravity',
      'Claude',
      'Grok',
    ]);
    await mode.getByRole('button', { name: 'Done' }).click();

    const ais = await openAis(page);
    await expect(aiRow(page, 'Claude')).toBeVisible();
    await expect(aiRow(page, 'ChatGPT')).toHaveCount(0);
    await ais.locator('summary', { hasText: 'Add an AI' }).click();
    await expect(ais.getByText('npm run codex:login')).toBeVisible();
    await expect(ais.getByText('npm run grok:login')).toHaveCount(0);
  });

  test('shows how much of each subscription is used and warns above 85%', async ({ page }) => {
    const now = Date.now();
    const last7Days = { messages: 4, inputTokens: 10, outputTokens: 20 };
    const window = (key: string, label: string, utilization: number | null) => ({
      key,
      label,
      utilization,
      resetsAtMs: now + 3_600_000,
      updatedAt: now,
    });
    let refreshed = 0;
    await page.route('**/api/usage**', (route) => {
      if (route.request().url().includes('refresh=1')) refreshed += 1;
      return route.fulfill({
        json: {
          providers: [
            {
              provider: 'claude',
              canRefresh: true,
              last7Days,
              windows: [
                window('five_hour', '5 hours', refreshed > 0 ? 0.4 : 0.91),
                window('week', 'Week', 0.5),
              ],
            },
            { provider: 'grok', canRefresh: false, last7Days, windows: [window('week', 'Week', null)] },
          ],
        },
      });
    });
    await page.goto('/');
    await page.locator('button.mode-pill-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: /^Ask Selected/ }).click();
    await page.getByRole('button', { name: 'Done' }).click();
    const claude = page.locator('.agent-picker-row').getByRole('button', { name: /Claude/ });
    await expect(claude).toContainText('91%');

    await openAis(page);
    await expect(aiRow(page, 'Claude')).toContainText('91%');
    await openAi(page, 'Claude');
    const use = aisSheet(page).getByRole('region', { name: 'How full it is' });
    await expect(use.getByRole('progressbar', { name: 'Claude, 5 hours' })).toHaveAttribute('value', '91');
    await expect(use.locator('.usage-meter.high')).toHaveCount(1);
    await expect(use.getByRole('progressbar')).toHaveCount(2);
    await expect(use.getByText(/^Resets /)).toHaveCount(2);

    await use.getByRole('button', { name: 'Refresh subscription use' }).click();
    await expect(use.getByRole('progressbar', { name: 'Claude, 5 hours' })).toHaveAttribute('value', '40');
    await expect(use.locator('.usage-meter.high')).toHaveCount(0);
    expect(refreshed).toBe(1);

    // Grok reports when its week starts again, but no figure.
    await aisSheet(page).getByRole('button', { name: 'Back' }).click();
    await openAi(page, 'Grok');
    await expect(use.getByRole('progressbar')).toHaveCount(0);
    await expect(use.getByText(/^Resets /)).toHaveCount(1);
  });
});

test('the prompt box grows with the text up to 40% of the screen and keeps its buttons apart', async ({
  page,
}) => {
  await page.route('**/api/usage**', (route) => route.fulfill({ json: { providers: [] } }));
  await page.goto('/');
  const box = page.getByRole('textbox', { name: 'Message prompt' });
  const height = async () => (await box.boundingBox())!.height;
  const oneLine = await height();

  await box.fill(Array.from({ length: 6 }, (_, i) => `Line ${i + 1}`).join('\n'));
  await expect.poll(height).toBeGreaterThan(oneLine * 2.5);
  const { scroll, client } = await box.evaluate((el) => ({
    scroll: el.scrollHeight,
    client: el.clientHeight,
  }));
  expect(scroll).toBeLessThanOrEqual(client + 1);

  await box.fill(Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join('\n'));
  const screen = page.viewportSize()!;
  await expect.poll(height).toBeGreaterThan(screen.height * 0.35);
  expect(await height()).toBeLessThanOrEqual(screen.height * 0.4 + 1);
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeInViewport({ ratio: 1 });

  // The text has the full width; the buttons are in their own row below it.
  const text = (await box.boundingBox())!;
  const dock = (await page.locator('.composer-box').boundingBox())!;
  expect(text.width).toBeGreaterThan(dock.width - 4);
  expect((await chip(page).boundingBox())!.y).toBeGreaterThanOrEqual(text.y + text.height - 1);

  // With less room, as when the keyboard is open, it takes less.
  await page.setViewportSize({ width: screen.width, height: 480 });
  await expect.poll(height).toBeLessThanOrEqual(480 * 0.4 + 1);

  await box.fill('');
  await expect.poll(height).toBeLessThanOrEqual(oneLine + 1);
});

test('the access button works the same in a conversation the server already knows', async ({ page }) => {
  await openFake(page, teamConversation({ runs: [], messages: [] }));
  let body: unknown = null;
  await page.route(`**/api/threads/${THREAD_ID}`, (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    body = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.locator('button.mode-pill-btn').click();
  await page
    .getByRole('radiogroup', { name: "Check the team's plan first" })
    .getByRole('radio', { name: 'Always' })
    .click();
  await expect.poll(() => body).toEqual({ planCheck: 'always' });
});

test('signing out takes a second tap', async ({ page }) => {
  let signedOut = 0;
  await page.route('**/api/auth/logout', (route) => {
    signedOut += 1;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /settings/i }).first().click();
  const settings = page.locator('dialog[aria-labelledby="settings-sheet-title"]');
  await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Tap again to sign out' })).toBeVisible();
  expect(signedOut).toBe(0);
  await settings.getByRole('button', { name: 'Tap again to sign out' }).click();
  await expect.poll(() => signedOut).toBe(1);
});
