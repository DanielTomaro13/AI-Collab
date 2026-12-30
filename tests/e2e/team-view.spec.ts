import { expect, test, type Page } from '@playwright/test';
import {
  PLAN,
  REVIEW,
  RUN_ID,
  THREAD_ID,
  emit,
  emitAll,
  fakeMessage,
  fakeRun,
  fakeWorkItems,
  finishedTeamConversation,
  openFake,
  teamConversation,
} from './fakes.js';

/** The way models write their machine-readable part, in pieces as it streams in. */
const PLAN_REPLY = [
  'I split the work in three parts.\n\n',
  '```ai-collab-plan\n{"goal": "A launch plan",',
  ' "execution": "team", "subtasks": [{"id": "s1",',
];

const agentRow = (page: Page, name: string) =>
  page.locator('button.team-agent-row').filter({
    has: page.locator('.team-agent-row-title', { hasText: name }),
  });

async function expectNoJson(page: Page) {
  const text = await page.locator('main').innerText();
  expect(text).not.toMatch(/[{}]|criticalGap|patchedSections|ai-collab-|"goal"/);
}

test.describe('Team runs', () => {
  test('shows who does what while the team works, in words and with a clock', async ({ page }) => {
    await openFake(
      page,
      teamConversation({
        workItems: fakeWorkItems({ s1: 'completed', s2: 'pending', s3: 'running' }),
        messages: [
          fakeMessage({
            id: 'draft-s1',
            kind: 'subtask',
            stepRoleLabel: 'Planner',
            content: '# Week by week\n\nTest first.',
            latencyMs: 21_000,
          }),
          fakeMessage({
            id: 'draft-s3',
            kind: 'subtask',
            agentId: 'grok',
            stepRoleLabel: 'Skeptic',
            status: 'streaming',
            content: 'The payment provider may need two weeks.',
          }),
        ],
      }),
    );
    const card = page.locator('section[aria-label="Team progress"]');
    await expect(card.locator('.team-progress-phase')).toHaveText('Step 2 of 4: writing');
    await expect(agentRow(page, 'Claude')).toContainText('Finished “Week by week plan”');
    await expect(agentRow(page, 'Claude')).toContainText('Done');
    await expect(agentRow(page, 'Grok')).toContainText('Writing “Risks and how to handle them”');
    await expect(agentRow(page, 'Grok')).toContainText('7 words so far');
    await expect(agentRow(page, 'ChatGPT')).toContainText('Next');

    const clock = card.locator('.team-progress-time');
    const before = await clock.innerText();
    await expect(clock).not.toHaveText(before);

    // The next part starts, and its agent searches the web.
    await emit(page, 'message.started', {
      message: fakeMessage({
        id: 'draft-s2',
        kind: 'subtask',
        agentId: 'codex',
        stepRoleLabel: 'Accountant',
        status: 'streaming',
        createdAt: Date.now(),
      }),
    });
    await emit(page, 'message.activity', {
      messageId: 'draft-s2',
      agentId: 'codex',
      activity: { kind: 'web_search', detail: 'hosting prices', outcome: 'used' },
    });
    await expect(agentRow(page, 'ChatGPT')).toContainText('Searching: hosting prices');

    // Only the step is read out, not every second or word.
    await expect(card.getByRole('status')).toHaveCount(1);
    await expect(card.getByRole('status')).toHaveText(/^Step 2 of 4: writing/);
  });

  test('says so when an agent fails and another takes over', async ({ page }) => {
    await openFake(
      page,
      teamConversation({
        workItems: fakeWorkItems({ s1: 'completed', s2: 'running', s3: 'completed' }, { s2: 'claude' }),
        messages: [
          fakeMessage({
            id: 'failed-s2',
            kind: 'subtask',
            agentId: 'codex',
            stepRoleLabel: 'Accountant',
            status: 'error',
            errorDetail: 'It stopped answering.',
          }),
          fakeMessage({
            id: 'draft-s2',
            kind: 'subtask',
            stepRoleLabel: 'Accountant',
            status: 'streaming',
          }),
        ],
      }),
    );
    await expect(agentRow(page, 'ChatGPT')).toContainText('Claude took it over');
    await expect(agentRow(page, 'ChatGPT')).toContainText('Failed');
    await expect(agentRow(page, 'Claude')).toContainText('taken over from ChatGPT');
  });

  test('names the question an agent answers, and counts that step', async ({ page }) => {
    const question = {
      id: 'question',
      runId: RUN_ID,
      from: 'claude',
      to: 'grok',
      question: 'Which risk comes first?',
      answer: null,
      answerMessageId: null,
      createdAt: Date.now(),
    };
    await openFake(
      page,
      teamConversation({ workItems: fakeWorkItems({ s1: 'completed', s2: 'completed', s3: 'completed' }) }),
    );
    await emit(page, 'team.question', { question });
    await emit(page, 'message.started', {
      message: fakeMessage({ id: 'answer', kind: 'team_answer', agentId: 'grok', status: 'streaming' }),
    });
    await expect(page.locator('.team-progress-phase')).toHaveText(
      "Step 3 of 5: answering each other's questions",
    );
    await expect(agentRow(page, 'Grok')).toContainText('Answering Claude: “Which risk comes first?”');
  });

  test('never shows the raw plan while it is being written', async ({ page }) => {
    await openFake(
      page,
      teamConversation({
        runs: [fakeRun({ planJson: null })],
        messages: [fakeMessage({ id: 'plan', kind: 'team_plan', status: 'streaming' })],
      }),
    );
    const card = page.locator('section[aria-label="Team progress"]');
    await expect(card.locator('.team-progress-phase')).toHaveText('Step 1 of 4: making a plan');
    for (const text of PLAN_REPLY) {
      await emit(page, 'message.delta', { messageId: 'plan', text });
      await page.waitForTimeout(120);
      await expectNoJson(page);
    }
    await card.locator('button.team-agent-row').first().click();
    const full = page.locator('dialog[open]');
    await expect(full).toContainText('I split the work in three parts.');
    await expect(full).not.toContainText('execution');
  });

  test('puts the answer first, then who wrote what and what the reviewers found', async ({ page }) => {
    await openFake(page, finishedTeamConversation());
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      const answer = page.locator('article.message-card');
      await expect(answer).toHaveCount(1);
      await expect(answer).toContainText('Team answer');
      await expect(answer).toContainText('Open in four weeks.');
      await expect(answer.getByRole('link')).toHaveCount(2);

      const toggle = page.getByRole('button', { name: /How the team did it/ });
      await expect(toggle).toContainText('3 sections, 2 reviews, 2 gaps found, 1 fix suggested');
      expect((await toggle.boundingBox())!.y).toBeGreaterThan((await answer.boundingBox())!.y);
      await toggle.click();

      const details = page.locator('.teamwork-drawer');
      const section = (title: string) => details.getByRole('listitem').filter({ hasText: title }).first();
      await expect(section('Week by week plan')).toContainText('Claude · Planner');
      await expect(section('Budget')).toContainText('ChatGPT · Accountant');
      await expect(section('Budget')).toContainText('Searched: shop hosting prices');
      await expect(section('Risks and how to handle them')).toContainText('taken over from Antigravity');

      await expect(details.getByText('The advertising costs are missing.')).toBeVisible();
      await expect(details.getByText('The return policy is not mentioned.')).toBeVisible();
      await expect(details.locator('strong', { hasText: '500 euros' })).toBeAttached();
      await expectNoJson(page);

      await details.getByRole('button', { name: /Read draft of “Budget”/ }).click();
      const full = page.locator('dialog[open]');
      await expect(full).toContainText('Hosting costs 40 euros a month.');
      await page.keyboard.press('Escape');
      await expect(full).toBeHidden();
      await expect(details.getByRole('button', { name: /Read draft of “Budget”/ })).toBeFocused();
    }
  });

  test('says that the answer is ready and starts at its top', async ({ page }) => {
    const finished = finishedTeamConversation();
    const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n');
    const messages = finished.messages.map((m) => (m.id === 'final' ? { ...m, content: long } : m));
    await openFake(page, { ...finished, messages, runs: [fakeRun({ planJson: JSON.stringify(PLAN) })] });
    await expect(page.locator('section[aria-label="Team progress"]')).toBeVisible();
    const announced = page.locator('main > .sr-only[role="status"]');
    await expect(announced).toHaveText('');
    await emit(page, 'run.completed', { run: finished.runs[0]! });
    await expect(announced).toHaveText('The answer is ready.');
    await expect(page.getByText('Paragraph 1.', { exact: true })).toBeInViewport();
    await expect(page.getByText('Paragraph 60.', { exact: true })).not.toBeInViewport();
  });

  test('reads findings from the review itself when they were not stored apart', async ({ page }) => {
    const conversation = finishedTeamConversation();
    conversation.messages = conversation.messages.map((m) =>
      m.id === 'review-1'
        ? {
            ...m,
            parsedVerdictJson: null,
            content: `Good work.\n\n\`\`\`ai-collab-review\n${JSON.stringify(REVIEW)}\n\`\`\``,
          }
        : m,
    );
    await openFake(page, conversation);
    await page.getByRole('button', { name: /How the team did it/ }).click();
    await expect(page.getByText('The advertising costs are missing.')).toBeVisible();
    await expectNoJson(page);
  });
});

test('the question stays on screen until the owner goes down to the newest text', async ({ page }) => {
  const agents = ['claude', 'grok', 'codex', 'antigravity'] as const;
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'parallel', selectedAgents: [...agents] })],
      messages: [
        ...teamConversation().messages,
        ...agents.map((agentId) => fakeMessage({ id: agentId, agentId, status: 'streaming' })),
      ],
    }),
  );
  await expect(page.getByText('Thinking…')).toHaveCount(4);
  const feed = page.locator('main.feed-container');
  const leftBelow = () => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  // More text arrives between two scroll events than counts as the end of the page.
  const write = async (from: number) => {
    await emitAll(
      page,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'message.delta' as const,
        payload: {
          messageId: agents[i % agents.length],
          text: `Paragraph ${from + i}. ${'word '.repeat(60)}\n\n`,
        },
      })),
      5,
    );
    await expect(page.getByText(new RegExp(`^Paragraph ${from + 39}\\.`))).toBeAttached();
  };

  await write(0);
  // Reading starts at the question. The text goes on below, and a button says so.
  await expect(page.locator('.user-bubble').last()).toBeInViewport({ ratio: 1 });
  const newText = page.getByRole('button', { name: /New text/ });
  await newText.click();
  await expect.poll(leftBelow).toBeLessThanOrEqual(2);
  await expect(newText).toHaveCount(0);

  // From there on the end is followed.
  await write(40);
  await expect.poll(leftBelow).toBeLessThanOrEqual(2);
  // Also when a line with a clock in it needs one line more. What the owner opens does not move the page.
  const grow = (px: number) =>
    page.locator('.work-note').evaluate((el, height) => {
      el.style.paddingBottom = `${height}px`;
    }, px);
  await grow(13);
  await expect.poll(leftBelow).toBeLessThanOrEqual(2);
  await grow(313);
  await page.waitForTimeout(200);
  expect(await leftBelow()).toBe(300);
  await grow(0);

  // Scrolling up holds the page still, and says when there is more.
  await feed.evaluate((el) => el.scrollBy(0, -600));
  await expect.poll(leftBelow).toBeGreaterThan(500);
  await emit(page, 'message.delta', { messageId: 'claude', text: 'One more line.' });
  await expect(newText).toBeVisible();
  expect(await leftBelow()).toBeGreaterThan(500);
});

test('the figures of who did how much do not break their line anew while the clock goes on', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.clock.install();
  const agents = ['claude', 'grok', 'codex', 'antigravity'] as const;
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'parallel', selectedAgents: [...agents] })],
      messages: [
        ...teamConversation().messages,
        ...agents.map((agentId) => fakeMessage({ id: agentId, agentId, status: 'streaming', content: 'Some words.' })),
      ],
    }),
  );
  const line = page.locator('.work-how-much-toggle');
  await expect(line).toContainText(/Claude\s\d+\ss/);
  const heights = new Set<number>();
  for (let second = 0; second < 12; second += 1) {
    await page.clock.runFor(1_000);
    heights.add((await line.boundingBox())!.height);
  }
  expect([...heights]).toHaveLength(1);
});

test('a council never shows the raw verdicts while they are being written', async ({ page }) => {
  await openFake(
    page,
    teamConversation({
      runs: [fakeRun({ mode: 'council' })],
      rounds: [
        {
          id: 'r2',
          runId: RUN_ID,
          roundIndex: 2,
          roundKind: 'critique',
          labelMapJson: null,
          status: 'running',
          startedAt: Date.now(),
          finishedAt: null,
        },
      ],
      messages: [
        fakeMessage({ id: 'draft', content: 'My first draft.' }),
        fakeMessage({ id: 'critique', kind: 'critique', agentId: 'grok', status: 'streaming' }),
      ],
    }),
  );
  for (const text of [
    'Response B is right about the dates.\n\n',
    '```ai-collab-verdict\n{"stance": "revised",',
    ' "reason": "The dates were wrong."}\n```',
  ]) {
    await emit(page, 'message.delta', { messageId: 'critique', text });
    await expect(page.getByText('Response B is right about the dates.')).toBeVisible();
    await expectNoJson(page);
  }
});

test.describe('Checking the plan', () => {
  async function openWaitingPlan(page: Page, configSnapshot: Record<string, unknown> = {}) {
    await openFake(page, teamConversation({ runs: [fakeRun({ planJson: null, configSnapshot })] }));
    await emit(page, 'team.plan.waiting', {
      plan: PLAN,
      workItems: fakeWorkItems({}),
      deadlineMs: Date.now() + 299_000,
    });
    const card = page.locator('section[aria-label="Check the team\'s plan"]');
    await expect(card).toBeVisible();
    return card;
  }

  test('the owner changes who does what, leaves a part out, adds a note and starts', async ({
    page,
  }) => {
    let decision: unknown = null;
    await page.route(`**/api/runs/${RUN_ID}/plan`, (route) => {
      decision = route.request().postDataJSON();
      return route.fulfill({ json: { ok: true } });
    });
    const card = await openWaitingPlan(page);
    await expect(card).toContainText(PLAN.goal);
    await expect(card.locator('.plan-card-countdown')).toContainText(/Starts by itself in 4:[45]\d/);

    await card.getByLabel('Who does “Budget”').selectOption({ label: 'Grok' });
    await card.getByRole('button', { name: 'Remove “Risks and how to handle them”' }).click();
    await expect(card.getByRole('button', { name: 'Put back “Risks and how to handle them”' })).toBeVisible();
    await card.getByLabel('Note for the team (optional)').fill('Our budget is 2000 euros.');
    await card.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => decision).toEqual({
      action: 'approve',
      note: 'Our budget is 2000 euros.',
      owners: { s2: 'grok' },
      remove: ['s3'],
    });

    const plan = { ...PLAN, subtasks: PLAN.subtasks.slice(0, 2) };
    await emit(page, 'team.plan.approved', {
      plan,
      workItems: fakeWorkItems({ s1: 'running', s3: 'skipped' }, { s2: 'grok' }),
      by: 'user',
      solo: false,
    });
    await expect(card).toBeHidden();
    const progress = page.locator('section[aria-label="Team progress"]');
    await expect(progress).toContainText('Step 2 of 4');
    await expect(progress).not.toContainText('Risks and how to handle them');
  });

  test('questions can be answered, and say what happens without an answer', async ({ page }) => {
    let decision: unknown = null;
    await page.route(`**/api/runs/${RUN_ID}/plan`, (route) => {
      decision = route.request().postDataJSON();
      return route.fulfill({ json: { ok: true } });
    });
    const questions = [
      { id: 'q1', question: 'Do you ship abroad?', assumption: 'Only inside the country.' },
      { id: 'q2', question: 'Who writes the texts?', assumption: '' },
    ];
    await openFake(page, teamConversation());
    await emit(page, 'team.plan.waiting', {
      plan: { ...PLAN, questions },
      workItems: fakeWorkItems({}),
      deadlineMs: Date.now() + 299_000,
    });
    const card = page.locator('section[aria-label="Check the team\'s plan"]');
    await expect(card).toContainText('Without an answer the team goes by this: Only inside the country.');
    await expect(card).toContainText('Without an answer the team decides.');
    const field = card.getByRole('textbox', { name: 'Do you ship abroad?' });
    expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await field.fill('Yes, to Austria.');
    await card.getByRole('textbox', { name: 'Who writes the texts?' }).fill('  ');
    await card.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => decision).toEqual({ action: 'approve', answers: { q1: 'Yes, to Austria.' } });
  });

  test('the list of agents says who cannot use what the conversation allows', async ({ page }) => {
    const card = await openWaitingPlan(page, {
      access: {
        web: true,
        projectId: 'p1',
        projectName: 'shop',
        agents: { claude: { web: true, files: true, changes: false }, grok: { web: true, files: false, changes: false } },
      },
    });
    await expect(card.getByLabel('Who does “Budget”').locator('option')).toHaveText([
      'Antigravity (chat only)',
      'Claude',
      'Grok (no files)',
      'ChatGPT',
    ]);
    // The closed list has little room on a phone, so the line above it says this for the chosen agent.
    const facts = card.getByRole('listitem').filter({ hasText: 'Budget' }).first().locator('.option-card-desc');
    await expect(facts).toContainText('· chat only');
    await card.getByLabel('Who does “Budget”').selectOption('grok');
    await expect(facts).toContainText('· no files');
    await card.getByLabel('Who does “Budget”').selectOption('claude');
    await expect(facts).not.toContainText(/chat only|no files|no web/);
  });

  test('one AI can answer instead, and the run can be stopped', async ({ page }) => {
    const calls: unknown[] = [];
    await page.route(`**/api/runs/${RUN_ID}/plan`, (route) => {
      calls.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await page.route(`**/api/runs/${RUN_ID}/stop`, (route) => {
      calls.push('stop');
      return route.fulfill({ json: { ok: true } });
    });
    const card = await openWaitingPlan(page);
    await card.getByRole('button', { name: 'Let one AI answer' }).click();
    await expect.poll(() => calls).toEqual([{ action: 'solo' }]);
    await card.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect.poll(() => calls).toEqual([{ action: 'solo' }, 'stop']);
  });

  test('says why an answer came too late and shows the run as it is', async ({ page }) => {
    await page.route(`**/api/runs/${RUN_ID}/plan`, (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'RUN_CONFLICT', message: 'The team already started.' } },
      }),
    );
    const card = await openWaitingPlan(page);
    await page.route(`**/api/threads/${THREAD_ID}`, (route) =>
      route.fulfill({
        json: { ...teamConversation({ workItems: fakeWorkItems({ s1: 'running' }) }), latestSeq: 9 },
      }),
    );
    await card.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page.getByText('The team already started.')).toBeVisible();
    await expect(card).toBeHidden();
    await expect(page.locator('section[aria-label="Team progress"]')).toBeVisible();
  });

  test('is still there after a reload, with every button easy to tap', async ({ page }) => {
    const waiting = teamConversation({
      runs: [fakeRun({ status: 'waiting_steer', planJson: JSON.stringify(PLAN) })],
      workItems: fakeWorkItems({}),
    });
    await openFake(page, waiting);
    const card = page.locator('section[aria-label="Check the team\'s plan"]');
    await expect(card).toContainText('Starts by itself if you do not answer');
    for (const control of await card.locator('button, select').all()) {
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(0);
  });
});

test('a real team run asks the owner, then the agents ask each other', async ({ page }) => {
  await page.goto('/');
  await page.locator('button.mode-pill-btn').click();
  const sheet = page.locator('dialog[aria-labelledby="mode-sheet-title"]');
  await sheet.getByRole('button', { name: /Work Together \(Team\)/i }).click();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await page
    .getByRole('textbox', { name: 'Message prompt' })
    .fill('Plan our street party. Ask me if something is unclear, and ask each other.');
  await page.getByRole('button', { name: 'Send prompt' }).click();

  const card = page.locator('section[aria-label="Check the team\'s plan"]');
  await card.getByRole('textbox', { name: 'Who is this for?' }).fill('For the neighbours.');
  await card.getByRole('button', { name: 'Start', exact: true }).click();

  const main = page.getByRole('main', { name: 'Conversation feed' });
  await expect(main.getByRole('heading', { name: /Converged Deliverable/i })).toBeVisible();
  await expect(main).toContainText('My answer: For the neighbours.');
  await main.getByRole('button', { name: /How the team did it/i }).click();
  const exchange = main.locator('section[aria-label="What they asked each other"]');
  await expect(exchange).toContainText(/Claude asked [A-Z]/);
  await expect(exchange).toContainText('comes first, the rest can follow.');
  await expectNoJson(page);

  // Everything is still there after a reload.
  await page.reload();
  await main.getByRole('button', { name: /How the team did it/i }).click();
  await expect(exchange).toContainText('comes first, the rest can follow.');
});
