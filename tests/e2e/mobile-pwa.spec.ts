import { expect, test, type Page } from '@playwright/test';
import type { ProviderHealth, ProviderId } from '../../src/shared/types.js';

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

test.describe('Layer 6: Mobile PWA End-to-End', () => {
  test('agent chip toggles, Parallel streaming, segmented tabs, + Ask Missing, Work It Out -> Council Verdict, Decision Card, and Room Brief sheet', async ({
    page,
  }) => {
    await page.goto('/');

    await expect(page.locator('button.mode-pill-btn')).toContainText('Auto');
    await chooseComposerIntent(page, /Ask Selected/i);

    // 1. Agent chip toggles (`aria-pressed`)
    const picker = page.getByRole('group', { name: 'Select AI agents' });
    const agyChip = picker.getByRole('button', { name: /Antigravity/i });
    const claudeChip = picker.getByRole('button', { name: /Claude/i });
    const grokChip = picker.getByRole('button', { name: /Grok/i });

    await expect(agyChip).toHaveAttribute('aria-pressed', 'true');
    await expect(claudeChip).toHaveAttribute('aria-pressed', 'true');
    await expect(grokChip).toHaveAttribute('aria-pressed', 'true');

    // Toggle Grok off -> back on -> off (leave Antigravity + Claude selected for + Ask Missing)
    await grokChip.click();
    await expect(grokChip).toHaveAttribute('aria-pressed', 'false');
    await grokChip.click();
    await expect(grokChip).toHaveAttribute('aria-pressed', 'true');
    await grokChip.click();
    await expect(grokChip).toHaveAttribute('aria-pressed', 'false');

    // 2. Parallel send + live streaming
    const composer = page.getByRole('textbox', { name: 'Message prompt' });
    await composer.fill('Compare SQLite WAL and IndexedDB caching for mobile PWAs.');
    await page.getByRole('button', { name: 'Send prompt' }).click();

    // Thread deep-link route updates to `/t/:id`
    await expect(page).toHaveURL(/\/t\/.+/);

    const feed = page.getByRole('main', { name: 'Conversation feed' });

    // Live streamed mock replies appear and finish for Antigravity & Claude
    await expect(feed.getByRole('heading', { name: 'Antigravity Systems Perspective' })).toBeVisible();
    await expect(feed.getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();

    // Wait for run completion so follow-up controls appear
    const askGrokBtn = feed.getByRole('button', { name: /\+ Ask Grok/i });
    await expect(askGrokBtn).toBeVisible();

    // 3. Segmented `All / Agent` tabs on Parallel turn
    const parallelTabs = feed.getByRole('tablist', { name: 'Whose answers to show' });
    await expect(parallelTabs.getByRole('tab', { name: /^All/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await parallelTabs.getByRole('tab', { name: /Claude/i }).click();
    await expect(parallelTabs.getByRole('tab', { name: /Claude/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(feed.getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();
    await expect(feed.getByRole('heading', { name: 'Antigravity Systems Perspective' })).toBeHidden();

    await parallelTabs.getByRole('tab', { name: /^All/i }).click();
    await expect(feed.getByRole('heading', { name: 'Antigravity Systems Perspective' })).toBeVisible();

    // 4. `+ Ask Missing` adds Grok cleanly to the completed Parallel turn (wait for full completion)
    await askGrokBtn.click();
    const grokCard = feed.locator('article').filter({ hasText: 'Grok Pragmatic Stress-Test' });
    await expect(grokCard).toBeVisible();
    await expect(grokCard.getByText(/\btok\b/)).toBeVisible();
    await expect(parallelTabs.getByRole('tab', { name: /Grok/i })).toBeVisible();

    // 5. `Work It Out ->` promotes Parallel turn directly into Council R2 + Synthesis
    const promoteBtn = feed.getByRole('button', { name: /Work It Out/i });
    await expect(promoteBtn).toBeVisible();
    await promoteBtn.click();

    // Council Verdict Banner renders
    const verdictBanner = feed.locator('section[aria-label="Council Verdict"]');
    await expect(verdictBanner).toBeVisible();
    await expect(verdictBanner).toContainText(/Majority Verdict|Consensus Reached|Split Verdict/i);

    // Tier 2 Debate Summary Strip expands Tier 3 with segmented Council tabs
    const debateStrip = feed.locator('button.debate-strip-btn');
    await expect(debateStrip).toBeVisible();
    await expect(debateStrip).toHaveAttribute('aria-expanded', 'false');
    await debateStrip.click();
    await expect(debateStrip).toHaveAttribute('aria-expanded', 'true');

    const councilTabs = feed.getByRole('tablist', { name: 'Whose texts to show' });
    await expect(councilTabs).toBeVisible();
    await councilTabs.getByRole('tab', { name: /Grok/i }).click();
    await expect(councilTabs.getByRole('tab', { name: /Grok/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await councilTabs.getByRole('tab', { name: /^All$/i }).click();

    // 6. Apply to Brief + Room Brief sheet verification
    const applyBriefBtn = verdictBanner.getByRole('button', { name: /Apply to Brief/i });
    await expect(applyBriefBtn).toBeVisible();
    await applyBriefBtn.click();

    await page.getByRole('button', { name: 'Open Room Brief' }).click();
    const briefDialog = page.locator('dialog[aria-labelledby="brief-sheet-title"]');
    await expect(briefDialog).toBeVisible();
    const briefTextarea = briefDialog.getByRole('textbox', { name: 'Room Brief' });
    await expect(briefTextarea).toHaveValue(/Locked Decisions/i);
    await briefDialog.getByRole('button', { name: 'Save Brief' }).click();
    await expect(briefDialog).toBeHidden();

    // 7. Tappable Decision Card resolves cleanly
    const decisionCard = feed.locator('section[aria-label="Decision required"]');
    await expect(decisionCard).toBeVisible();
    const recommendedOpt = decisionCard.getByRole('button', { name: /Adopt Modular Core Plan/i });
    await expect(recommendedOpt).toBeVisible();
    await recommendedOpt.click();

    await expect(decisionCard.getByText(/You chose: Adopt Modular Core Plan/i)).toBeVisible();
  });

  test('enforces mobile layout invariants: zero horizontal overflow, >=44px tap targets, >=16px composer font, and light/dark parity', async ({
    page,
  }) => {
    await page.goto('/');

    // Wait for primary mobile shell controls
    const composer = page.getByRole('textbox', { name: 'Message prompt' });
    await expect(composer).toBeVisible();

    // 1. Zero horizontal overflow (`scrollWidth <= innerWidth`)
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);

    // 2. Composer textarea font-size >= 16px (prevents iOS Safari auto-zoom)
    const composerFontSize = await composer.evaluate((el) =>
      Number.parseFloat(window.getComputedStyle(el).fontSize),
    );
    expect(composerFontSize).toBeGreaterThanOrEqual(16);

    // 3. Key touch tap targets >= 44px height
    const tapTargets = [
      page.locator('button.mode-pill-btn'),
      page.getByRole('button', { name: 'Add a picture, PDF or text file' }),
      page.getByRole('button', { name: 'Send prompt' }),
      page.getByRole('button', { name: 'Open Room Brief' }),
      page.getByRole('button', { name: 'Open Settings' }),
      page.getByRole('button', { name: 'Open conversations' }),
    ];

    for (const locator of tapTargets) {
      await expect(locator).toBeVisible();
      const box = await locator.boundingBox();
      expect(box, 'Expected visible tap target to have a bounding box').not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.width).toBeGreaterThanOrEqual(44);
    }

    // 4. Light & Dark color-scheme parity
    await page.emulateMedia({ colorScheme: 'light' });
    const lightColors = await page.evaluate(() => {
      const style = window.getComputedStyle(document.body);
      return {
        bg: style.backgroundColor,
        fg: style.color,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    expect(lightColors.scrollWidth).toBeLessThanOrEqual(lightColors.innerWidth);

    await page.emulateMedia({ colorScheme: 'dark' });
    const darkColors = await page.evaluate(() => {
      const style = window.getComputedStyle(document.body);
      return {
        bg: style.backgroundColor,
        fg: style.color,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    expect(darkColors.scrollWidth).toBeLessThanOrEqual(darkColors.innerWidth);

    // Light and dark themes must produce distinct canvas and text colors
    expect(darkColors.bg).not.toBe(lightColors.bg);
    expect(darkColors.fg).not.toBe(lightColors.fg);
  });

  test('default Auto composer sends without agent chips and shows RoutingBadge plus Ask the whole team', async ({
    page,
  }) => {
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
    await expect(page.getByText('Type below, or start with something that is ready to go.')).toBeVisible();
    await expect(page.locator('button.mode-pill-btn')).toContainText('Auto');
    await expect(page.getByRole('group', { name: 'Select AI agents' })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveAttribute(
      'placeholder',
      'Ask anything…',
    );

    const composer = page.getByRole('textbox', { name: 'Message prompt' });
    await composer.fill('What is SQLite WAL?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);

    const feed = page.getByRole('main', { name: 'Conversation feed' });
    await expect(feed.locator('.routing-badge')).toBeVisible();
    await expect(feed.locator('.routing-badge-label')).toContainText(/Auto → Claude/i);
    await expect(feed.getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();

    const escalateBtn = feed.getByRole('button', { name: /Ask the whole team/i });
    await expect(escalateBtn).toBeVisible();
    await expect(escalateBtn).toBeEnabled();
  });

  test('Team collaborate shows live TeamProgressCard then a unified answer and how the team did it', async ({
    page,
  }) => {
    await page.goto('/');
    await chooseComposerIntent(page, /Work Together \(Team\)/i);
    await expect(page.locator('button.mode-pill-btn')).toContainText('Team');
    await expect(page.getByRole('group', { name: 'Select AI agents' })).toHaveCount(0);

    const composer = page.getByRole('textbox', { name: 'Message prompt' });
    await composer.fill('Design and implement a bounded collaborative workflow.');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);

    const feed = page.getByRole('main', { name: 'Conversation feed' });
    const progress = feed.locator('section[aria-label="Team progress"]');
    await expect(progress).toBeVisible();
    await expect(progress.locator('.team-progress-phase')).toBeVisible();

    await expect(feed.getByRole('heading', { name: /Converged Deliverable/i })).toBeVisible({
      timeout: 30_000,
    });
    await expect(feed.locator('section[aria-label="Council Verdict"]')).toBeVisible();

    const teamwork = feed.getByRole('button', { name: /How the team did it/i });
    await expect(teamwork).toBeVisible();
    await expect(teamwork).toHaveAttribute('aria-expanded', 'false');
    await teamwork.click();
    await expect(teamwork).toHaveAttribute('aria-expanded', 'true');
    await expect(feed.getByRole('heading', { name: 'Who wrote what' })).toBeVisible();
    await expect(feed.getByText(/Claude · Architect/i)).toBeVisible();
  });

  test('Auto pill stays usable for 1/2/3 ready providers and explains when none are ready', async ({
    page,
  }) => {
    await stubProviderHealth(page, ['claude']);
    await page.goto('/');
    const pill = page.locator('button.mode-pill-btn');
    await expect(pill).toContainText('Auto (Claude)');
    await expect(pill).toBeEnabled();
    await expectNoHorizontalOverflow(page);

    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeEnabled();
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(page.locator('.feed-container').getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();

    await page.unroute('**/api/providers/health**');
    await stubProviderHealth(page, ['claude', 'grok']);
    await page.goto('/');
    await expect(page.locator('button.mode-pill-btn')).toHaveText(/Auto/);
    await expect(page.locator('button.mode-pill-btn')).not.toContainText('Auto (');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(
      page.getByRole('heading', {
        name: /Claude Architectural Analysis|Grok Pragmatic Stress-Test/i,
      }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue('');

    await page.unroute('**/api/providers/health**');
    await stubProviderHealth(page, ['antigravity', 'claude', 'grok']);
    await page.goto('/');
    await expect(page.locator('button.mode-pill-btn')).toContainText('Auto');
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeDisabled();

    await page.unroute('**/api/providers/health**');
    await stubProviderHealth(page, []);
    await page.goto('/');
    await expect(page.locator('button.mode-pill-btn')).toBeEnabled();
    await expect(page.getByRole('status').filter({ hasText: /No agent is ready/ })).toBeVisible();
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeDisabled();
    await expectNoHorizontalOverflow(page);
  });

  test('Ask the whole team ignores double-tap and opens live TeamProgressCard without leftover CTA', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);

    const feed = page.getByRole('main', { name: 'Conversation feed' });
    await expect(feed.locator('.routing-badge')).toBeVisible();
    await expect(feed.getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    let escalatePosts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/escalate')) escalatePosts += 1;
    });

    const escalateBtn = feed.getByRole('button', { name: /Ask the whole team/i });
    await expect(escalateBtn).toBeVisible();
    await escalateBtn.evaluate((button) => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await expect(feed.locator('section[aria-label="Team progress"]')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(escalatePosts).toBe(1);

    await expect(feed.getByRole('heading', { name: /Converged Deliverable/i })).toBeVisible({
      timeout: 30_000,
    });
    await expect(feed.getByRole('button', { name: /Ask the whole team/i })).toHaveCount(0);

    const teamwork = feed.getByRole('button', { name: /How the team did it/i });
    await teamwork.click();
    await expect(feed.getByRole('heading', { name: 'Who wrote what' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test('reloads mid and after a collaborate run without stuck streaming badges', async ({
    page,
  }) => {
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
    await expectNoHorizontalOverflow(page);

    await page.reload();
    await expect
      .poll(async () => {
        const live = await feed.locator('section[aria-label="Team progress"]').count();
        const done = await feed.getByRole('heading', { name: /Converged Deliverable/i }).count();
        return live + done;
      })
      .toBeGreaterThan(0);

    await expect(feed.getByRole('heading', { name: /Converged Deliverable/i })).toBeVisible({
      timeout: 30_000,
    });
    await expect(feed.locator('.team-status-pill.streaming')).toHaveCount(0);

    await page.reload();
    await expect(feed.getByRole('heading', { name: /Converged Deliverable/i })).toBeVisible();
    await expect(feed.locator('.team-status-pill.streaming')).toHaveCount(0);
    const teamwork = feed.getByRole('button', { name: /How the team did it/i });
    await teamwork.click();
    await expect(feed.locator('.teamwork-drawer')).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test('hydrates older IndexedDB snapshots that omit workItems and routing', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('What is SQLite WAL?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page).toHaveURL(/\/t\/.+/);
    await expect(page.locator('.feed-container').getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();

    const threadId = page.url().split('/t/')[1];
    if (!threadId) throw new Error('missing thread id');

    await expect
      .poll(async () =>
        page.evaluate(async (id) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open('ai-collab-cache', 1);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const snap = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
            const tx = db.transaction('snapshots', 'readonly');
            const req = tx.objectStore('snapshots').get(id);
            req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
            req.onerror = () => reject(req.error);
          });
          db.close();
          // Once the finished answer is saved, the app has no reason to write the copy again.
          return JSON.stringify(snap?.messages ?? '').includes('Claude Architectural Analysis');
        }, threadId),
      )
      .toBe(true);

    await page.evaluate(async (id) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('ai-collab-cache', 1);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const snap = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        const tx = db.transaction('snapshots', 'readonly');
        const req = tx.objectStore('snapshots').get(id);
        req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
        req.onerror = () => reject(req.error);
      });
      if (!snap) throw new Error('missing cached snapshot');
      delete snap.workItems;
      const runs = Array.isArray(snap.runs) ? (snap.runs as Array<Record<string, unknown>>) : [];
      snap.runs = runs.map((run) => {
        const next = { ...run };
        const cfg =
          next.configSnapshot && typeof next.configSnapshot === 'object'
            ? { ...(next.configSnapshot as Record<string, unknown>) }
            : {};
        delete cfg.routing;
        next.configSnapshot = cfg;
        delete next.planJson;
        delete next.artifactMd;
        return next;
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').put(snap);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, threadId);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    await page.route('**/api/threads/**', async (route) => {
      const url = route.request().url();
      if (route.request().method() === 'GET' && !url.includes('/events')) {
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.reload();
    await expect(page.locator('.feed-container').getByRole('heading', { name: 'Claude Architectural Analysis' })).toBeVisible();
    await expect(page.locator('.routing-badge-label')).toContainText(/Claude/i);
    expect(pageErrors).toEqual([]);
    await expectNoHorizontalOverflow(page);
  });
});
