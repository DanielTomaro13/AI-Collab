import { expect, test, type Page } from '@playwright/test';
import type { ThreadSummary } from '../../src/shared/types.js';
import {
  PLAN,
  THREAD_ID,
  emit,
  fakeMessage,
  fakeRun,
  fakeThread,
  fakeWorkItems,
  openFake,
  teamConversation,
} from './fakes.js';

test.use({
  viewport: { width: 1440, height: 900 },
  isMobile: false,
  hasTouch: false,
  deviceScaleFactor: 1,
});

const AGENTS = ['claude', 'grok', 'codex', 'antigravity'] as const;

function compared(count: number) {
  const agents = AGENTS.slice(0, count);
  return teamConversation({
    runs: [fakeRun({ mode: 'parallel', status: 'completed', selectedAgents: agents })],
    messages: [
      ...teamConversation().messages,
      ...agents.map((agentId) =>
        fakeMessage({ id: agentId, agentId, content: 'A sentence that takes some room. '.repeat(12) }),
      ),
    ],
  });
}

async function answerBoxes(page: Page) {
  await expect(page.locator('.answers-grid .message-card').first()).toBeVisible();
  return page
    .locator('.answers-grid .message-card')
    .evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().toJSON() as DOMRect));
}

async function expectNoSidewaysScroll(page: Page) {
  const extra = await page
    .locator('main.feed-container')
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(extra).toBeLessThanOrEqual(0);
}

test('three answers stand next to each other, wide enough to read', async ({ page }) => {
  await openFake(page, compared(3));
  const boxes = await answerBoxes(page);
  expect(new Set(boxes.map((b) => Math.round(b.top))).size).toBe(1);
  for (const box of boxes) expect(box.width).toBeGreaterThan(320);
  await expectNoSidewaysScroll(page);
});

test('four answers stand two and two, and in one row on a very wide window', async ({ page }) => {
  await openFake(page, compared(4));
  const rows = (boxes: DOMRect[]) => new Set(boxes.map((b) => Math.round(b.left))).size;
  expect(rows(await answerBoxes(page))).toBe(2);
  await page.setViewportSize({ width: 1900, height: 1000 });
  await expect.poll(async () => rows(await answerBoxes(page))).toBe(4);
  await expectNoSidewaysScroll(page);
});

test('the list of conversations is always there, and lines stay short enough to read', async ({
  page,
}) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'parallel', status: 'completed', selectedAgents: ['claude'] })],
      messages: [
        ...teamConversation().messages,
        fakeMessage({ content: 'A sentence that takes some room. '.repeat(20) }),
      ],
    }),
  );
  await expect(page.getByRole('button', { name: 'New conversation', exact: true })).toBeInViewport();
  await expect(page.locator('.drawer-list')).toBeInViewport();
  const text = (await page.locator('.markdown-body p').first().boundingBox())!;
  expect(text.width).toBeLessThan(760);
  expect(text.width).toBeGreaterThan(520);
});

test('the list says at once that the open conversation waits for the owner', async ({ page }) => {
  let activeRunStatus: ThreadSummary['activeRunStatus'] = 'running';
  await page.route('**/api/threads', (route) =>
    route.fulfill({
      json: {
        threads: [
          {
            ...fakeThread(),
            activeRunId: 'fake-run',
            activeRunStatus,
            latestSeq: 1,
            unreadCount: 0,
            hasPendingDecision: false,
            messageCount: 1,
          },
        ],
      },
    }),
  );
  await openFake(page, teamConversation());
  const row = page.locator('.thread-item').first();
  await expect(row).toContainText('Running');
  const plan = { plan: PLAN, workItems: fakeWorkItems({}) };
  activeRunStatus = 'waiting_steer';
  await emit(page, 'team.plan.waiting', { ...plan, deadlineMs: Date.now() + 299_000 });
  await expect(row).toContainText('Check the plan');
  activeRunStatus = 'running';
  await emit(page, 'team.plan.approved', { ...plan, by: 'user', solo: false });
  await expect(row).toContainText('Running');
});

test('the arrow keys move between tabs', async ({ page }) => {
  await openFake(page, compared(3));
  await page.getByRole('tab', { name: /^All \(3\)/ }).focus();
  await page.keyboard.press('ArrowRight');
  const claude = page.locator('.agent-tabs').getByRole('tab', { name: 'Claude' });
  await expect(claude).toBeFocused();
  await expect(claude).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.message-card')).toHaveCount(1);
  await page.keyboard.press('End');
  await expect(page.locator('.agent-tabs').getByRole('tab', { name: 'ChatGPT' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.message-card')).toHaveCount(3);
});

test('Enter sends, but not while a word is still being put together', async ({ page }) => {
  await openFake(page, compared(3));
  let sent = 0;
  await page.route(`**/api/threads/${THREAD_ID}/runs`, (route) => {
    sent += 1;
    return route.fulfill({ status: 500, json: { error: { message: 'Not now' } } });
  });
  const box = page.getByRole('textbox', { name: 'Message prompt' });
  await box.fill('Konnichiwa');
  await box.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await box.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  await page.waitForTimeout(200);
  expect(sent).toBe(0);
  await box.press('Enter');
  await expect.poll(() => sent).toBe(1);
});
