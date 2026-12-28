import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ProviderHealth, ProviderId } from '../../src/shared/types.js';

const TINY_PNG = path.resolve('tests/e2e/fixtures/tiny.png');

async function openModeSheet(page: Page) {
  await page.locator('button.mode-pill-btn').click();
  const sheet = page.locator('dialog[aria-labelledby="mode-sheet-title"]');
  await expect(sheet).toBeVisible();
  return sheet;
}

async function chooseComposerIntent(page: Page, name: RegExp | string) {
  const sheet = await openModeSheet(page);
  await sheet.getByRole('button', { name }).click();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
}

function healthSnapshot(readyIds: ProviderId[]): { providers: ProviderHealth[] } {
  const all: ProviderId[] = ['antigravity', 'claude', 'grok'];
  return {
    providers: all.map((provider) => ({
      provider,
      enabled: true,
      transport: 'mock',
      ready: readyIds.includes(provider),
      authStatus: 'ok',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: false,
      capabilities: {
        supportsImages: provider === 'antigravity',
        supportsJsonSchema: provider !== 'grok',
        models: { fast: 'mock-fast', deep: 'mock-deep' },
      },
      lastCheckedAt: Date.now(),
      detail: readyIds.includes(provider) ? 'ready' : 'Not ready',
    })),
  };
}

async function stubProviderHealth(page: Page, readyIds: ProviderId[]) {
  await page.route('**/api/providers/health**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(healthSnapshot(readyIds)),
    });
  });
}

function collectConsoleProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (err) => problems.push(`pageerror: ${String(err)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console.error: ${msg.text()}`);
  });
  return problems;
}

test.describe('Pass 2: PWA, 390px flows, and provider edge cases', () => {
  test('service worker contract uses versioned cache, network-first HTML, and SKIP_WAITING', async ({
    request,
  }) => {
    const res = await request.get('/sw.js');
    expect(res.ok()).toBeTruthy();
    expect(res.headers()['cache-control'] ?? '').toMatch(/no-store|no-cache/i);
    const body = await res.text();
    expect(body).toContain("const SHELL_CACHE = 'ai-collab-shell-v5'");
    expect(body).toContain("cache: 'no-store'");
    expect(body).toContain("req.mode === 'navigate'");
    expect(body).toContain('SKIP_WAITING');
    expect(body).toContain('self.clients.claim()');
    expect(body).not.toContain("ai-collab-shell-v1");
    expect(body).not.toContain("ai-collab-shell-v2");
    expect(body).not.toContain("ai-collab-shell-v3");
    expect(body).not.toContain("ai-collab-shell-v4");
    expect(body).toContain("contentType.startsWith('text/html')");
  });

  test('the note at a picture follows the agents that will be asked', async ({ page }) => {
    await stubProviderHealth(page, ['antigravity', 'claude', 'grok']);
    await page.goto('/');
    await page.locator('input.hidden-file-input').setInputFiles(TINY_PNG);
    await expect(page.locator('.attachment-chip')).toBeVisible();
    const note = page.locator('.composer-attachments .attachment-warning');
    await expect(note).toHaveCount(0);

    await chooseComposerIntent(page, /^Work Together/);
    await expect(note).toHaveText('Claude and Grok cannot look at pictures, so only Antigravity will answer.');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('@grok what is this');
    await expect(note).toHaveText(
      'Grok cannot look at pictures, so this message cannot be sent. Choose Antigravity, or take the pictures out.',
    );
    await expectNoHorizontalOverflow(page);
  });

  test('a relay asks the agents of its steps, whoever was chosen for other modes', async ({ page }) => {
    await stubProviderHealth(page, ['antigravity', 'claude', 'grok']);
    await page.goto('/');
    await chooseComposerIntent(page, /^Ask Selected/);
    const picked = page.locator('.agent-picker-row button[aria-pressed="true"]');
    await expect(picked).toHaveCount(3);
    await picked.first().click();
    await expect(picked).toHaveCount(2);
    await chooseComposerIntent(page, /^Relay/);
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('Write a short poem about rain');
    const started = page.waitForRequest((req) => req.url().endsWith('/runs') && req.method() === 'POST');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    const { selectedAgents, relayConfig } = (await started).postDataJSON() as {
      selectedAgents: ProviderId[];
      relayConfig: Array<{ agentId: ProviderId }>;
    };
    expect(selectedAgents).toHaveLength(3);
    expect(selectedAgents).toEqual(relayConfig.map((step) => step.agentId));
  });

  test('Auto image attach keeps the 390px composer aligned and clears chips after send', async ({
    page,
  }) => {
    const problems = collectConsoleProblems(page);
    await page.goto('/');
    await expect(page.locator('button.mode-pill-btn')).toContainText('Auto');

    await page.locator('input.hidden-file-input').setInputFiles(TINY_PNG);
    const chip = page.locator('.attachment-chip');
    await expect(chip).toBeVisible();
    await expect(chip.locator('img.attachment-thumb')).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const send = page.getByRole('button', { name: 'Send prompt' });
    const sendBox = await send.boundingBox();
    const viewport = page.viewportSize();
    expect(sendBox).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(sendBox!.x + sendBox!.width).toBeLessThanOrEqual(viewport!.width);

    const remove = page.getByRole('button', { name: /Remove /i });
    const removeBox = await remove.boundingBox();
    expect(removeBox).not.toBeNull();
    expect(removeBox!.height).toBeGreaterThanOrEqual(44);
    expect(removeBox!.width).toBeGreaterThanOrEqual(44);

    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is in this screenshot?');
    await send.click();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(page.locator('.attachment-chip')).toHaveCount(0);
    await expect(page.locator('.routing-badge-label')).toContainText(/Auto →/i);
    await expect(
      page.getByRole('heading', {
        name: /Claude Architectural Analysis|Antigravity Systems Perspective|Grok Pragmatic Stress-Test/i,
      }),
    ).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(problems).toEqual([]);
  });

  test('failed Auto send keeps the attached photo chip', async ({ page }) => {
    await page.goto('/');
    await page.locator('input.hidden-file-input').setInputFiles(TINY_PNG);
    await expect(page.locator('.attachment-chip')).toBeVisible();

    await page.route('**/api/threads/*/runs', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'INTERNAL_ERROR', message: 'Simulated send failure', retryable: true },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByRole('textbox', { name: 'Message prompt' }).fill('Keep this photo if send fails');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page.getByText(/Simulated send failure/i)).toBeVisible();
    await expect(page.locator('.attachment-chip')).toHaveCount(1);
  });

  test('a photo stays even when sending fails before the new conversation is on screen', async ({ page }) => {
    await page.addInitScript(() => {
      const real = window.fetch;
      const body = { error: { code: 'INTERNAL_ERROR', message: 'Simulated send failure' } };
      // Nothing else gets a turn between the new conversation and this answer.
      const answerAtOnce = Object.assign(
        new Response(null, { status: 500, headers: { 'content-type': 'application/json' } }),
        { json: () => Promise.resolve(body) },
      );
      window.fetch = (input, init) =>
        init?.method === 'POST' && /\/runs$/.test(String(input))
          ? Promise.resolve(answerAtOnce)
          : real(input, init);
    });
    await page.goto('/');
    await page.locator('input.hidden-file-input').setInputFiles(TINY_PNG);
    await expect(page.locator('.attachment-chip')).toBeVisible();
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('Keep this photo');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page.getByText(/Simulated send failure/i)).toBeVisible();
    await expect(page).toHaveURL(/\/t\//);
    await expect(page.locator('.attachment-chip')).toHaveCount(1);
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue('Keep this photo');
  });

  test('steer then Stop mid-collaborate recovers the ready composer', async ({ page }) => {
    const problems = collectConsoleProblems(page);
    await page.goto('/');
    await chooseComposerIntent(page, /Work Together \(Team\)/i);
    await page.getByRole('textbox', { name: 'Message prompt' }).fill(
      'Design and implement a bounded collaborative workflow.',
    );
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);

    const feed = page.getByRole('main', { name: 'Conversation feed' });
    await expect(feed.locator('section[aria-label="Team progress"]')).toBeVisible();

    const steer = page.getByRole('textbox', { name: 'Note for the agents' });
    await expect(steer).toBeVisible();
    await steer.fill('Focus the specialists on the rollback path.');
    await page.getByRole('button', { name: 'Send note' }).click();
    await expect(page.getByText(/Note added/i)).toBeVisible();

    await page.getByRole('button', { name: 'Stop the answer' }).click();
    await expect(page.getByText(/Stopping…/)).toBeVisible();

    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator('button.mode-pill-btn')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add a picture, PDF or text file' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(problems).toEqual([]);
  });

  test('FullscreenSheet opens from live TeamProgressCard and a team draft without overflow', async ({
    page,
  }) => {
    const problems = collectConsoleProblems(page);
    await page.goto('/');
    await chooseComposerIntent(page, /Work Together \(Team\)/i);
    await page.getByRole('textbox', { name: 'Message prompt' }).fill(
      'Design and implement a bounded collaborative workflow.',
    );
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);

    const feed = page.getByRole('main', { name: 'Conversation feed' });
    const progress = feed.locator('section[aria-label="Team progress"]');
    await expect(progress).toBeVisible();
    const liveRow = progress.locator('button.team-agent-row').first();
    await expect(liveRow).toBeVisible();
    await liveRow.click();

    const sheet = page.locator('dialog.fullscreen-dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.sheet-title')).not.toHaveText('');
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(sheet).toBeHidden();
    await expectNoHorizontalOverflow(page);

    await expect(feed.getByRole('heading', { name: /Converged Deliverable/i })).toBeVisible({
      timeout: 30_000,
    });
    const teamwork = feed.getByRole('button', { name: /How the team did it/i });
    await teamwork.click();
    await expect(feed.locator('.teamwork-drawer')).toBeVisible();

    const inspect = feed.getByRole('button', { name: /Read draft of/i }).first();
    await expect(inspect).toBeVisible();
    await inspect.click();
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(problems).toEqual([]);
  });

  test('ModeSheet switching persists intent across reload', async ({ page }) => {
    await page.goto('/');
    const pill = page.locator('button.mode-pill-btn');
    await expect(pill).toContainText('Auto');

    await chooseComposerIntent(page, /Work Together \(Team\)/i);
    await expect(pill).toContainText('Team');

    await chooseComposerIntent(page, /Single Model/i);
    await expect(pill).not.toContainText('Auto');
    await expect(pill).not.toContainText('Team');

    await chooseComposerIntent(page, /Ask Selected/i);
    await expect(pill).toContainText('Ask Selected');
    await expect(page.getByRole('group', { name: 'Select AI agents' })).toBeVisible();

    await chooseComposerIntent(page, /^Auto/);
    await expect(pill).toContainText('Auto');

    await chooseComposerIntent(page, /Work Together \(Team\)/i);
    await expect(pill).toContainText('Team');
    const stored = await page.evaluate(() => localStorage.getItem('ai_collab_intent_new'));
    expect(stored).toBe('team');

    await page.reload();
    await expect(page.locator('button.mode-pill-btn')).toContainText('Team');
    await expectNoHorizontalOverflow(page);
  });

  test('Claude-only Auto hides Escalate with a hint and Team explains that it needs two agents', async ({
    page,
  }) => {
    const problems = collectConsoleProblems(page);
    await stubProviderHealth(page, ['claude']);
    await page.goto('/');
    await expect(page.locator('button.mode-pill-btn')).toContainText('Auto (Claude)');

    const sheet = await openModeSheet(page);
    await expect(sheet.getByText(/Needs two agents that are ready/)).toBeVisible();
    await sheet.getByRole('button', { name: /Work Together \(Team\)/i }).click();
    await expect(sheet.getByRole('status').filter({ hasText: /Only one agent is ready/ })).toBeVisible();
    await sheet.getByRole('button', { name: 'Done' }).click();

    await chooseComposerIntent(page, /^Auto/);
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);
    // The conversation may already have a title with the same words.
    const feed = page.getByRole('main', { name: 'Conversation feed' });
    await expect(feed.getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();

    await expect(feed.getByRole('button', { name: /Ask the whole team/i })).toHaveCount(0);
    await expect(feed.getByText(/The team needs two agents that are ready/)).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(problems).toEqual([]);
  });

  test('ModeSheet and composer secondary controls meet 44px tap targets', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('tap target check');
    const clear = page.getByRole('button', { name: 'Clear text' });
    await expect(clear).toBeVisible();
    const clearBox = await clear.boundingBox();
    expect(clearBox).not.toBeNull();
    expect(clearBox!.width).toBeGreaterThanOrEqual(44);
    expect(clearBox!.height).toBeGreaterThanOrEqual(44);

    const sheet = await openModeSheet(page);
    const targets = [
      sheet.getByRole('button', { name: /Auto/i }).first(),
      sheet.getByRole('button', { name: /Work Together \(Team\)/i }),
      sheet.getByRole('button', { name: 'Done' }),
      sheet.getByRole('button', { name: 'Close', exact: true }),
      sheet.getByRole('radio', { name: 'Fast', exact: true }),
      sheet.getByRole('radio', { name: 'Deep', exact: true }),
    ];
    for (const locator of targets) {
      await expect(locator).toBeVisible();
      const box = await locator.boundingBox();
      expect(box, 'Expected ModeSheet tap target to have a bounding box').not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    await expectNoHorizontalOverflow(page);
  });
});
