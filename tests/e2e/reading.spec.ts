import { expect, test, type Page } from '@playwright/test';
import { RUN_ID, THREAD_ID, emit, fakeMessage, fakeRun, openFake, teamConversation } from './fakes.js';

const VERDICT = JSON.stringify({
  consensus: 'split',
  tl_dr: 'Start small.',
  decision_card: {
    prompt: 'Which market first?',
    options: [
      { id: 'a', label: 'Berlin' },
      { id: 'b', label: 'Vienna' },
    ],
  },
});

const round = (id: string, roundIndex: number, roundKind: 'independent' | 'critique', labels: unknown = null) => ({
  id,
  runId: RUN_ID,
  roundIndex,
  roundKind,
  labelMapJson: labels ? JSON.stringify(labels) : null,
  status: 'completed' as const,
  startedAt: Date.now() - 40_000,
  finishedAt: Date.now() - 20_000,
});

function council(status: 'running' | 'completed') {
  const at = Date.now() - 40_000;
  return teamConversation({
    runs: [fakeRun({ mode: 'council', status, selectedAgents: ['claude', 'grok'], currentRound: 2 })],
    rounds: [
      round('r1', 1, 'independent'),
      round('r2', 2, 'critique', { claude: { proposal_A: 'grok' }, grok: { proposal_A: 'claude' } }),
    ],
    messages: [
      ...teamConversation().messages,
      fakeMessage({ id: 'd1', kind: 'reply', roundId: 'r1', content: 'First draft text.', createdAt: at }),
      fakeMessage({
        id: 'd2',
        kind: 'reply',
        roundId: 'r1',
        agentId: 'grok',
        content: 'Second draft text.',
        createdAt: at,
      }),
      fakeMessage({
        id: 'c1',
        kind: 'critique',
        roundId: 'r2',
        content: 'proposal_A forgets the budget.',
        createdAt: at + 1000,
      }),
      fakeMessage({
        id: 's',
        kind: 'synthesis',
        content: 'The final answer text.',
        parsedVerdictJson: status === 'completed' ? VERDICT : null,
        status: status === 'completed' ? 'completed' : 'streaming',
        createdAt: at + 2000,
      }),
    ],
  });
}

const topOf = async (page: Page, text: string | RegExp) =>
  (await page.getByText(text).first().boundingBox())!.y;

async function expectOrder(page: Page, texts: Array<string | RegExp>) {
  await expect(page.getByText(texts[0]!).first()).toBeVisible();
  const tops = await Promise.all(texts.map((text) => topOf(page, text)));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
}

test('a council at work reads from the drafts down to the answer, with names', async ({ page }) => {
  await openFake(page, council('running'));
  await expect(page.getByText('Grok forgets the budget.')).toBeVisible();
  await expect(page.getByText('Checks Grok')).toBeVisible();
  await expect(page.getByText(/proposal/i)).toHaveCount(0);
  await expectOrder(page, ['First draft text.', 'Grok forgets the budget.', 'The final answer text.']);
});

test('a finished council shows the answer, then the decision, then how they got there', async ({ page }) => {
  await openFake(page, council('completed'));
  await page.getByRole('button', { name: /How they got there/ }).click();
  await expectOrder(page, [
    'The final answer text.',
    'Which market first?',
    'First draft text.',
    'Grok forgets the budget.',
  ]);

  const answer = page.locator('.synthesis-card');
  await expect(answer).toContainText('Split verdict');
  const [top, verdict, decision] = await Promise.all(
    [answer, page.locator('.verdict-banner'), page.getByText('Which market first?')].map(async (part) => (await part.boundingBox())!.y),
  );
  expect(top).toBeLessThan(verdict!);
  expect(verdict).toBeLessThan(decision!);
});

test('copying or sharing a final answer hands over the finished work', async ({ page }) => {
  await page.addInitScript(() => {
    const keep = (text: string) => Promise.resolve(void Object.assign(window, { handed: text }));
    Object.defineProperty(navigator.clipboard, 'writeText', { value: keep });
    Object.defineProperty(navigator, 'share', { value: (data: ShareData) => keep(data.text!) });
  });
  const handed = () => page.evaluate(() => (window as unknown as { handed: string }).handed);
  const conversation = council('completed');
  conversation.messages.at(-1)!.content = 'The finished poster.\n\n## Agreement and open points\n\nGrok changed its mind.';
  await openFake(page, conversation);

  const card = page.locator('.synthesis-card');
  await expect(card).toContainText('Grok changed its mind.');
  await card.getByRole('button', { name: 'Copy' }).click();
  await expect.poll(handed).toBe('The finished poster.');

  const banner = page.locator('.verdict-banner');
  await banner.getByRole('button', { name: 'Copy' }).click();
  await expect.poll(handed).toMatch(/^The finished poster\.[\s\S]*Grok changed its mind\.[\s\S]*Split verdict/);
  await banner.getByRole('button', { name: 'Share' }).click();
  await expect.poll(handed).toBe('The finished poster.');
});

test('what the agents agree on is readable below any code in the final answer', async ({ page }) => {
  const conversation = council('completed');
  conversation.messages.at(-1)!.content =
    '```markdown\n# Tool\n```sh\nnpm i\n```\nThat is all.\n```\n\n## Agreement and open points\n\n**Grok** changed its mind.';
  await openFake(page, conversation);
  const card = page.locator('.synthesis-card');
  await expect(card.getByRole('heading', { name: 'Agreement and open points' })).toBeVisible();
  await expect(card.locator('strong')).toHaveText('Grok');
});

test('a run that stops and needs the owner is shown without scrolling', async ({ page }) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'relay', selectedAgents: ['claude', 'grok'] })],
      messages: [
        ...teamConversation().messages,
        fakeMessage({ id: 'r1', kind: 'relay_step', content: 'A long step. '.repeat(400) }),
      ],
    }),
  );
  await expect(page.getByText(/^A long step/)).toBeVisible();
  await emit(page, 'run.paused', { status: 'paused_on_error', errorMessage: 'Grok did not answer.' });
  const feed = page.locator('main.feed-container');
  await expect
    .poll(() => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThanOrEqual(2);
});

test('a relay step that was stopped is not called a problem', async ({ page }) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'relay', status: 'paused_on_error', errorMessage: 'Aborted', selectedAgents: ['claude', 'grok'] })],
      messages: [
        ...teamConversation().messages,
        fakeMessage({ id: 'r1', kind: 'relay_step' }),
        fakeMessage({ id: 'r2', kind: 'relay_step', agentId: 'grok', status: 'aborted' }),
      ],
    }),
  );
  const bar = page.locator('.relay-paused-bar');
  await expect(bar).toContainText('This step was stopped');
  await expect(bar).not.toContainText('Aborted');
});

test('a command in a hint looks like something to type', async ({ page }) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'parallel', status: 'failed', selectedAgents: ['claude'] })],
      messages: [
        ...teamConversation().messages,
        fakeMessage({ status: 'error', errorCode: 'CLI_AUTH_EXPIRED', errorDetail: 'Not signed in' }),
      ],
    }),
  );
  const hint = page.locator('.error-box-hint');
  await expect(hint.locator('code').first()).toBeVisible();
  await expect(hint).not.toContainText('`');
});

test.describe('Text size', () => {
  const sizes = [
    { name: 'the usual text on a small phone', width: 320, scale: 1 },
    { name: 'text twice as large on a phone', width: 390, scale: 2 },
    { name: 'text twice as large on a small phone', width: 320, scale: 2 },
  ];

  for (const { name, width, scale } of sizes) {
    test(`${name} grows as asked and nothing sticks out at the side`, async ({ page, browserName }) => {
      await page.setViewportSize({ width, height: 740 });
      if (browserName === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Page.enable');
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16 * scale, fixed: 13 * scale } });
      }
      await openFake(page, council('completed'));
      if (browserName !== 'chromium') {
        // Safari's engine has no such setting here, so the page gets the size it would lead to.
        await page.evaluate((px) => document.documentElement.style.setProperty('font-size', `${px}px`), 16 * scale);
      }
      const answer = page.getByText('The final answer text.');
      await expect(answer).toBeVisible();
      expect(await answer.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeCloseTo(15 * scale, 1);
      await expectInside(page);

      await page.locator('button.mode-pill-btn').click();
      await page.getByRole('dialog').getByRole('button', { name: /^Ask Selected/ }).click();
      await expectInside(page);
      await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
      await page.getByRole('button', { name: 'Open Settings' }).click();
      await expect(page.getByRole('tab', { name: 'General' })).toBeVisible();
      await expectInside(page);
    });
  }
});

/** Every button and field that is on screen is there with its full width. */
async function expectInside(page: Page) {
  const outside = await page.evaluate(() => {
    const open = document.querySelector('dialog[open]') ?? document.body;
    return [...open.querySelectorAll<HTMLElement>('button, input, textarea, select, h1, h2')]
      .filter((el) => el.checkVisibility() && !el.closest('.agent-tabs, .thread-drawer'))
      .map((el) => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && (box.left < -1 || box.right > innerWidth + 1))
      .map(({ el }) => `${el.className} ${el.textContent?.slice(0, 40)}`);
  });
  expect(outside).toEqual([]);
}

test('another conversation opens at its latest question, wherever the last one was left', async ({ page }) => {
  const long = (threadId: string, runId: string, title: string) => {
    const base = teamConversation();
    const messages = ['first', 'second'].flatMap((name, i) => {
      const at = Date.now() - 60_000 + i * 10_000;
      const common = { threadId, runId: `${runId}-${name}`, createdAt: at };
      return [
        fakeMessage({ ...common, id: `${runId}-${name}-q`, role: 'user', kind: 'prompt', agentId: null, content: `The ${name} question in ${title}` }),
        fakeMessage({ ...common, id: `${runId}-${name}-a`, content: 'An answer with some length. '.repeat(120), createdAt: at + 1 }),
      ];
    });
    const runs = ['first', 'second'].map((name, i) =>
      fakeRun({
        id: `${runId}-${name}`,
        threadId,
        triggerMsgId: `${runId}-${name}-q`,
        mode: 'parallel',
        status: 'completed',
        selectedAgents: ['claude'],
        startedAt: Date.now() - 60_000 + i * 10_000,
      }),
    );
    return { ...base, thread: { ...base.thread, id: threadId, title }, runs, messages };
  };
  const shop = long(THREAD_ID, 'a', 'Shop');
  const garden = long('garden', 'b', 'Garden');
  await page.route('**/api/threads', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: {
            threads: [shop, garden].map(({ thread }) => ({
              ...thread,
              activeRunId: null,
              activeRunStatus: null,
              latestSeq: 1,
              unreadCount: 0,
              hasPendingDecision: false,
              changedFiles: 0,
              messageCount: 4,
            })),
          },
        })
      : route.fallback(),
  );
  await page.route('**/api/threads/garden', (route) => route.fulfill({ json: { ...garden, latestSeq: 1 } }));
  await page.route('**/api/threads/garden/read', (route) => route.fulfill({ json: { ok: true } }));

  await openFake(page, shop);
  await expect(page.getByText('The second question in Shop')).toBeInViewport({ ratio: 1 });
  const feed = page.locator('main.feed-container');
  await feed.evaluate((el) => el.scrollTo(0, 200));
  await page.getByRole('button', { name: 'Open conversations' }).click();
  await page.getByRole('button', { name: /^Garden/ }).click();
  await expect(page.getByText('The second question in Garden')).toBeInViewport({ ratio: 1 });
});
