import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import type { AdapterTurnRequest, ProviderId, RunRecord, TeamPlan } from '../src/shared/types.js';

const PROVIDERS: ProviderId[] = ['antigravity', 'claude', 'grok'];
const NONCE = '[a-f0-9]{32}';

type Phase =
  | 'plan'
  | 'subtask'
  | 'revision'
  | 'review'
  | 'converge'
  | 'r1'
  | 'critique'
  | 'synthesis'
  | 'relay'
  | 'direct';

interface Captured {
  phase: Phase;
  provider: ProviderId;
  system: string;
  prompt: string;
  startedAt: number;
}

type Script = (call: Captured) => string | undefined;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function phaseOf(req: AdapterTurnRequest): Phase {
  const system = req.systemPrompt;
  if (/lead coordinator of a collaborative/i.test(system)) return 'plan';
  if (/specialist on a collaborative team/i.test(system)) {
    return /revision round/i.test(`${system}\n${req.prompt}`) ? 'revision' : 'subtask';
  }
  if (/cross-reviewing attributed teammate/i.test(system)) return 'review';
  if (/lead synthesizing a collaborative team run/i.test(system)) return 'converge';
  if (/Round 1 of a multi-agent Council/i.test(system)) return 'r1';
  if (/ANTI-SYCOPHANCY/.test(system)) return 'critique';
  if (/neutral Moderator/i.test(system)) return 'synthesis';
  if (/sequential AI Relay/i.test(system)) return 'relay';
  return 'direct';
}

const CONVERGED =
  'CONVERGED ANSWER\n\n## What each agent contributed\nAll of it.\n\n```ai-collab-verdict\n{"consensus":"unanimous","confidence":0.8,"dissent_by":[],"recommended_action":"ship","needs_another_round":false}\n```';

function defaultReply(call: Captured): string {
  switch (call.phase) {
    case 'plan':
      return planReply(basePlan());
    case 'subtask':
      return `DRAFT_${call.provider}`;
    case 'revision':
      return `REVISED_${call.provider}`;
    case 'review':
      return reviewReply({}, `Looks fine to ${call.provider}.`);
    case 'converge':
      return CONVERGED;
    case 'r1':
      return `ORIGINAL_${call.provider}`;
    case 'critique':
      return `CRITIQUE_${call.provider}\n\n\`\`\`ai-collab-verdict\n{"stance":"kept","confidence":0.7,"top_risk":"RISK_${call.provider}"}\n\`\`\``;
    case 'synthesis':
      return 'SYNTHESIS_TEXT\n\n```ai-collab-verdict\n{"consensus":"majority","confidence":0.7}\n```';
    case 'relay':
      return `RELAY_${call.provider}`;
    default:
      return `DIRECT_${call.provider}`;
  }
}

function basePlan(overrides: Partial<TeamPlan> = {}): TeamPlan {
  return {
    goal: 'GOAL_TEXT ship a login service',
    execution: 'team',
    needsRevisionRound: false,
    successCriteria: ['CRITERION_ONE sessions expire', 'CRITERION_TWO logout revokes tokens'],
    subtasks: [
      subtask('s1', 'Schema design', 'claude'),
      subtask('s2', 'Session store', 'antigravity'),
      subtask('s3', 'Threat list', 'grok'),
    ],
    sharedArtifactOutline: ['Schema', 'Sessions', 'Threats'],
    ...overrides,
  };
}

function subtask(
  id: string,
  title: string,
  owner: ProviderId,
  dependsOn: string[] = [],
): TeamPlan['subtasks'][number] {
  return { id, title, owner, role: 'Specialist', instructions: `Do ${id}.`, dependsOn };
}

function planReply(plan: unknown): string {
  return `Plan\n\n\`\`\`ai-collab-plan\n${JSON.stringify(plan)}\n\`\`\``;
}

function reviewReply(
  review: {
    criticalGap?: boolean;
    gaps?: string[];
    patchedSections?: Array<{ section: string; patch: string }>;
    confidence?: number;
  },
  prose: string,
): string {
  const body = { criticalGap: false, gaps: [], patchedSections: [], confidence: 0.8, ...review };
  return `${prose}\n\n\`\`\`ai-collab-review\n${JSON.stringify(body)}\n\`\`\``;
}

async function boot(script: Script = () => undefined, env: Record<string, string> = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-teamwork-'));
  const calls: Captured[] = [];
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(tmpRoot, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(tmpRoot, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
      ...env,
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
  });
  cleanups.push(async () => {
    await server.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  for (const provider of PROVIDERS) {
    const adapter = server.adapters.getAdapter(provider) as MockProviderAdapter;
    adapter.setFaultOptions({
      delayMs: 1,
      chunkSize: 4000,
      customResponse: (req) => {
        const call: Captured = {
          phase: phaseOf(req),
          provider,
          system: req.systemPrompt,
          prompt: req.prompt,
          startedAt: Date.now(),
        };
        calls.push(call);
        return script(call) ?? defaultReply(call);
      },
    });
  }

  const thread = server.repo.createThread({ title: 'Teamwork prompts' });
  return {
    server,
    calls,
    threadId: thread.id,
    async run(opts: {
      mode: RunRecord['mode'];
      content?: string;
      agents?: ProviderId[];
      relay?: Array<{ agentId: ProviderId; role: string }>;
    }): Promise<RunRecord> {
      const { run } = await server.engine.startRun({
        threadId: thread.id,
        content: opts.content ?? 'USER_PROMPT design a login service',
        mode: opts.mode,
        routing: 'manual',
        selectedAgents: opts.agents ?? PROVIDERS,
        ...(opts.relay ? { relayConfig: opts.relay } : {}),
      });
      await server.engine.waitForRun(run.id);
      return server.repo.getRun(run.id)!;
    },
    of: (phase: Phase, provider?: ProviderId) =>
      calls.filter((c) => c.phase === phase && (!provider || c.provider === provider)),
    /** Vetoes matching adapter calls as provider failures. */
    failWhen(match: (ctx: { provider: ProviderId; roundKind?: string }) => boolean) {
      server.hooks.onBeforeAdapterCall('teamwork-fail', (ctx) =>
        match(ctx)
          ? {
              action: 'veto',
              code: 'CLI_EXIT_NONZERO',
              message: 'Injected failure',
              retryable: false,
            }
          : { action: 'allow' },
      );
    },
    /** Sends one steering note while the first call of `roundKind` is in flight. */
    steerDuring(roundKind: string, note: string) {
      const sent: { appliedTo?: string } = {};
      server.hooks.onBeforeAdapterCall(`teamwork-steer-${roundKind}`, async (ctx) => {
        if (ctx.roundKind === roundKind && sent.appliedTo === undefined) {
          sent.appliedTo = 'pending';
          const res = await server.engine.interject(ctx.runId, note, 'steer');
          sent.appliedTo = res.appliedTo;
        }
        return { action: 'allow' };
      });
      return sent;
    },
    steerEvents: () =>
      server.repo
        .getEventsAfter(thread.id, 0)
        .filter((e) => e.type === 'steer.applied')
        .map((e) => e.payload.appliedTo),
  };
}

/** The body of every fenced block that carries the call's own nonce. */
function blocks(call: Captured | undefined, tag: string): Array<{ attrs: string; body: string }> {
  if (!call) return [];
  const nonce = call.system.match(new RegExp(`nonce="(${NONCE})"`))?.[1] ?? 'missing';
  const re = new RegExp(`<${tag}((?: [a-z_]+="[^"]*")*)>\\n([\\s\\S]*?)\\n</${tag}>`, 'g');
  return [...call.prompt.matchAll(re)]
    .map((m) => ({ attrs: m[1] ?? '', body: m[2] ?? '' }))
    .filter((b) => b.attrs.includes(`nonce="${nonce}"`));
}

function blockWithId(call: Captured | undefined, id: string): string | undefined {
  return blocks(call, 'peer_output').find((b) => b.attrs.includes(`id="${id}"`))?.body;
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('collaborate revision round', () => {
  it('gives the reviser its own draft, the named feedback on it, and the critical gap', async () => {
    const t = await boot((call) => {
      if (call.phase !== 'review') return undefined;
      if (call.provider === 'grok') {
        return reviewReply(
          {
            criticalGap: true,
            gaps: ['s2 never revokes refresh tokens on logout'],
            patchedSections: [{ section: 's2', patch: 'GROK_PATCH delete tokens on logout' }],
          },
          'GROK_PROSE the session store is incomplete.',
        );
      }
      if (call.provider === 'claude') {
        return reviewReply({ gaps: ['s3 omits CSRF'] }, 'CLAUDE_PROSE reads well overall.');
      }
      return undefined;
    });
    const run = await t.run({ mode: 'collaborate' });

    const revisions = t.of('revision');
    expect(revisions.map((c) => c.provider).sort()).toEqual(['antigravity', 'grok']);
    const revision = t.of('revision', 'antigravity')[0]!;
    expect(blocks(revision, 'your_draft')[0]?.body).toContain('DRAFT_antigravity');
    const fromGrok = blockWithId(revision, 'grok_review') ?? '';
    expect(fromGrok).toContain('Grok');
    expect(fromGrok).toMatch(/critical gap/i);
    expect(fromGrok).toContain('s2 never revokes refresh tokens on logout');
    expect(fromGrok).toContain('GROK_PATCH delete tokens on logout');
    expect(fromGrok).toContain('GROK_PROSE the session store is incomplete.');
    expect(blockWithId(revision, 'claude_review')).toContain('CLAUDE_PROSE reads well overall.');
    expect(revision.prompt).not.toContain('s3 omits CSRF');
    expect(`${revision.system}\n${revision.prompt}`).toMatch(/full corrected/i);

    const converge = t.of('converge')[0]!;
    expect(converge.prompt).toContain('REVISED_antigravity');
    expect(converge.prompt).not.toContain('DRAFT_antigravity');
    expect(run.status).toBe('completed');
  });

  it('skips the revision round when the plan asked for one but no reviewer reported anything', async () => {
    const t = await boot((call) =>
      call.phase === 'plan' ? planReply(basePlan({ needsRevisionRound: true })) : undefined,
    );
    await t.run({ mode: 'collaborate' });
    expect(t.of('revision')).toHaveLength(0);
    expect(t.of('converge')[0]!.prompt).toContain('DRAFT_grok');
  });

  it('keeps the first draft when the revision fails', async () => {
    const t = await boot((call) =>
      call.phase === 'review' && call.provider === 'grok'
        ? reviewReply({ criticalGap: true, gaps: ['s2 is incomplete'] }, 'Fix s2.')
        : undefined,
    );
    t.failWhen((ctx) => ctx.roundKind === 'team_revision');
    await t.run({ mode: 'collaborate' });
    expect(t.of('converge')[0]!.prompt).toContain('DRAFT_antigravity');
  });
});

describe('collaborate review and converge prompts', () => {
  it('gives reviewers the goal and success criteria', async () => {
    const t = await boot();
    await t.run({ mode: 'collaborate' });
    const reviews = t.of('review');
    expect(reviews).toHaveLength(3);
    for (const review of reviews) {
      const goal = blocks(review, 'team_goal')[0]?.body ?? '';
      expect(goal).toContain('GOAL_TEXT');
      expect(goal).toContain('CRITERION_ONE sessions expire');
      expect(goal).toContain('CRITERION_TWO logout revokes tokens');
      for (const provider of PROVIDERS) {
        expect(countOf(review.prompt, `DRAFT_${provider}`)).toBe(1);
      }
    }
  });

  it('gives the lead each review by name, attributed patches, and marked conflicts', async () => {
    const t = await boot((call) => {
      if (call.phase !== 'review') return undefined;
      if (call.provider === 'grok') {
        return reviewReply(
          {
            gaps: ['GROK_GAP the schema stores raw emails'],
            confidence: 0.35,
            patchedSections: [
              { section: 's1', patch: 'use argon2' },
              { section: 'Deployment pipeline', patch: 'GROK_ORPHAN add a canary' },
            ],
          },
          'GROK_PROSE leaks personal data.',
        );
      }
      if (call.provider === 'antigravity') {
        return reviewReply(
          {
            confidence: 0.9,
            patchedSections: [
              { section: 'Schema design (Claude)', patch: 'use bcrypt, not argon2' },
              { section: 'Threat list', patch: 'AGY_PATCH add replay attacks' },
            ],
          },
          'AGY_PROSE mostly good.',
        );
      }
      // Fails validation: the confidence is out of range and the gap is not a string.
      return 'CLAUDE_PROSE two sections disagree on expiry.\n\n```ai-collab-review\n{"criticalGap":"unsure","gaps":[42]}\n```';
    });
    const run = await t.run({ mode: 'collaborate' });
    const converge = t.of('converge')[0]!;

    const goal = blocks(converge, 'team_goal')[0]?.body ?? '';
    expect(goal).toContain('GOAL_TEXT');
    expect(goal).toContain('CRITERION_TWO logout revokes tokens');

    const grok = blockWithId(converge, 'grok_review') ?? '';
    expect(grok).toContain('Reviewer: Grok');
    expect(grok).toContain('GROK_GAP the schema stores raw emails');
    expect(grok).toContain('GROK_PROSE leaks personal data.');
    expect(grok).toContain('0.35');
    expect(blockWithId(converge, 'antigravity_review')).toContain('AGY_PROSE mostly good.');
    expect(blockWithId(converge, 'claude_review')).toContain(
      'CLAUDE_PROSE two sections disagree on expiry.',
    );

    const artifact = blocks(converge, 'shared_artifact')[0]?.body ?? '';
    const patches = artifact.slice(artifact.indexOf('## Review patches'));
    const conflict = patches.match(/### [^\n]*Schema design[^\n]*CONFLICT[^\n]*\n[\s\S]*?(?=\n### |$)/)?.[0];
    expect(conflict).toBeDefined();
    expect(conflict).toMatch(/Grok[^\n]*\n+use argon2/);
    expect(conflict).toMatch(/Antigravity[^\n]*\n+use bcrypt, not argon2/);
    const threat = patches.match(/### [^\n]*Threat list[^\n]*\n[\s\S]*?(?=\n### |$)/)?.[0] ?? '';
    expect(threat).toContain('AGY_PATCH add replay attacks');
    expect(threat).not.toContain('CONFLICT');
    const orphan = patches.match(/### [^\n]*no section[^\n]*\n[\s\S]*$/i)?.[0] ?? '';
    expect(orphan).toContain('GROK_ORPHAN add a canary');
    expect(orphan).toContain('Deployment pipeline');
    expect(orphan).toContain('Grok');

    for (const provider of PROVIDERS) {
      expect(countOf(converge.prompt, `DRAFT_${provider}`)).toBe(1);
    }
    expect(run.artifactMd).toContain('CONVERGED ANSWER');
  });

  it('does not offer the lead a patch that a later revision of the section replaced', async () => {
    const t = await boot((call) =>
      call.phase === 'review' && call.provider === 'grok'
        ? reviewReply(
            {
              criticalGap: true,
              gaps: ['s2 never revokes refresh tokens'],
              patchedSections: [
                { section: 's2', patch: 'STALE_PATCH revoke tokens' },
                { section: 's1', patch: 'FRESH_PATCH add an index' },
              ],
            },
            'See gaps.',
          )
        : undefined,
    );
    await t.run({ mode: 'collaborate' });
    const converge = t.of('converge')[0]!;
    expect(converge.prompt).toContain('REVISED_antigravity');
    expect(converge.prompt).toContain('FRESH_PATCH add an index');
    expect(converge.prompt).not.toContain('STALE_PATCH');
  });

  it('sends long drafts in full while they fit and trims them only past the budget', async () => {
    const long = (provider: string) =>
      `HEAD_${provider} ${'x'.repeat(9000)} MIDDLE_${provider} ${'y'.repeat(9000)} TAIL_${provider}`;
    const script: Script = (call) => (call.phase === 'subtask' ? long(call.provider) : undefined);

    const roomy = await boot(script);
    await roomy.run({ mode: 'collaborate' });
    for (const call of [...roomy.of('review'), ...roomy.of('converge')]) {
      for (const provider of PROVIDERS) expect(call.prompt).toContain(`MIDDLE_${provider}`);
    }

    const tight = await boot(script, { CONTEXT_BUDGET_TOKENS: '6000' });
    await tight.run({ mode: 'collaborate' });
    for (const call of [...tight.of('review'), ...tight.of('converge')]) {
      expect(call.prompt.length).toBeLessThanOrEqual(6000 * 4);
      for (const provider of PROVIDERS) {
        expect(call.prompt).toContain(`HEAD_${provider}`);
        expect(call.prompt).toContain(`TAIL_${provider}`);
      }
      expect(call.prompt).toMatch(/\[\.\.\.truncated \d+ chars\.\.\.\]/);
    }
  });
});

describe('collaborate subtask dependencies', () => {
  const chain = () =>
    planReply(
      basePlan({
        subtasks: [
          subtask('s1', 'API contract', 'claude'),
          subtask('s2', 'Implementation', 'antigravity', ['s1']),
          subtask('s3', 'Tests', 'grok', ['s2']),
        ],
      }),
    );

  it('runs a chain in order and hands each step the finished output it depends on', async () => {
    const waiting: string[][] = [];
    const t = await boot((call) => {
      if (call.phase === 'plan') return chain();
      if (call.phase === 'subtask') {
        const run = t.server.repo.listRuns(t.threadId, 1)[0]!;
        waiting.push(
          t.server.repo
            .listWorkItemsByRun(run.id)
            .filter((w) => w.status === 'pending')
            .map((w) => w.subtaskId),
        );
      }
      return undefined;
    });
    const run = await t.run({ mode: 'collaborate' });

    expect(t.of('subtask').map((c) => c.provider)).toEqual(['claude', 'antigravity', 'grok']);
    expect(waiting).toEqual([['s2', 's3'], ['s3'], []]);
    const [first, second, third] = t.of('subtask');
    expect(blocks(first, 'peer_output')).toHaveLength(0);
    expect(blockWithId(second, 'claude_s1')).toContain('DRAFT_claude');
    expect(blockWithId(third, 'antigravity_s2')).toContain('DRAFT_antigravity');
    expect(third!.prompt).not.toContain('DRAFT_claude');
    expect(run.status).toBe('completed');

    const events = t.server.repo.getEventsAfter(t.threadId, 0);
    const order = events
      .filter((e) => e.type === 'team.subtask.started' || e.type === 'team.subtask.done')
      .map((e) => `${String(e.payload.subtaskId)}:${e.type.split('.').pop()}`);
    expect(order).toEqual([
      's1:started',
      's1:done',
      's2:started',
      's2:done',
      's3:started',
      's3:done',
    ]);
    const plan = events.find((e) => e.type === 'team.plan')!;
    expect((plan.payload.workItems as Array<{ status: string }>).map((w) => w.status)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
  });

  it('keeps independent subtasks parallel while a dependent one waits', async () => {
    const t = await boot((call) =>
      call.phase === 'plan'
        ? planReply(
            basePlan({
              subtasks: [
                subtask('s1', 'Schema', 'claude'),
                subtask('s2', 'Threats', 'grok'),
                subtask('s3', 'Implementation', 'antigravity', ['s1', 's2']),
              ],
            }),
          )
        : undefined,
    );
    await t.run({ mode: 'collaborate' });
    const events = t.server.repo
      .getEventsAfter(t.threadId, 0)
      .filter((e) => e.type === 'team.subtask.started' || e.type === 'team.subtask.done')
      .map((e) => `${String(e.payload.subtaskId)}:${e.type.split('.').pop()}`);
    expect(events.slice(0, 2)).toEqual(['s1:started', 's2:started']);
    expect(events.indexOf('s3:started')).toBeGreaterThan(events.indexOf('s1:done'));
    expect(events.indexOf('s3:started')).toBeGreaterThan(events.indexOf('s2:done'));
    const last = t.of('subtask', 'antigravity')[0];
    expect(blockWithId(last, 'claude_s1')).toContain('DRAFT_claude');
    expect(blockWithId(last, 'grok_s2')).toContain('DRAFT_grok');
  });

  it('breaks cycles, unknown ids, and self-references without stalling', async () => {
    const t = await boot((call) =>
      call.phase === 'plan'
        ? planReply(
            basePlan({
              subtasks: [
                subtask('s1', 'Contract', 'claude', ['s2']),
                subtask('s2', 'Implementation', 'antigravity', ['s1']),
                subtask('s3', 'Tests', 'grok', ['s3', 's9']),
              ],
            }),
          )
        : undefined,
    );
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('completed');
    expect(t.of('subtask')).toHaveLength(3);

    expect(blocks(t.of('subtask', 'claude')[0], 'missing_inputs')[0]?.body).toContain('s2');
    expect(blockWithId(t.of('subtask', 'antigravity')[0], 'claude_s1')).toContain('DRAFT_claude');
    const third = blocks(t.of('subtask', 'grok')[0], 'missing_inputs')[0]?.body ?? '';
    expect(third).toContain('s9');
    expect(third).not.toContain('s3');

    const notices = t.server.repo
      .getEventsAfter(t.threadId, 0)
      .filter((e) => e.type === 'run.notice')
      .map((e) => String(e.payload.message));
    expect(notices.some((m) => /dependenc/i.test(m))).toBe(true);
  });

  it('reassigns a failed input before the subtask that needs it starts', async () => {
    const t = await boot((call) => {
      if (call.phase === 'plan') {
        return planReply(
          basePlan({
            subtasks: [
              subtask('s1', 'Contract', 'grok'),
              subtask('s2', 'Implementation', 'antigravity', ['s1']),
            ],
          }),
        );
      }
      return undefined;
    });
    t.failWhen((ctx) => ctx.provider === 'grok' && ctx.roundKind === 'subtask');
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('completed_degraded');
    expect(blockWithId(t.of('subtask', 'antigravity')[0], 'claude_s1')).toContain('DRAFT_claude');
    const items = t.server.repo.listWorkItemsByRun(run.id);
    expect(items.map((w) => [w.subtaskId, w.owner, w.status])).toEqual([
      ['s1', 'claude', 'completed'],
      ['s2', 'antigravity', 'completed'],
    ]);
  });

  it('tells a dependent subtask when its input failed for good', async () => {
    const t = await boot((call) => (call.phase === 'plan' ? chain() : undefined));
    let contractAttempts = 0;
    t.server.hooks.onBeforeAdapterCall('fail-contract', (ctx) => {
      if (ctx.roundKind === 'subtask' && ctx.request.prompt.includes('Do s1.\n</your_subtask>')) {
        contractAttempts += 1;
        return {
          action: 'veto',
          code: 'CLI_EXIT_NONZERO',
          message: 'Injected failure',
          retryable: false,
        };
      }
      return { action: 'allow' };
    });
    const run = await t.run({ mode: 'collaborate' });
    expect(contractAttempts).toBe(2);
    expect(run.status).toBe('completed_degraded');
    const second = t.of('subtask', 'antigravity')[0];
    const missing = blocks(second, 'missing_inputs')[0]?.body ?? '';
    expect(missing).toContain('API contract');
    expect(missing).toMatch(/failed/i);
    expect(blockWithId(t.of('subtask', 'grok')[0], 'antigravity_s2')).toContain(
      'DRAFT_antigravity',
    );
  });

  it('stops waiting for a slow input once the wait limit has passed', async () => {
    const t = await boot((call) => (call.phase === 'plan' ? chain() : undefined), {
      WALL_TIMEOUT_MS: '1000',
    });
    t.server.hooks.onBeforeAdapterCall(
      'slow-contract',
      async (ctx) => {
        if (ctx.roundKind === 'subtask' && ctx.provider === 'claude') {
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
        return { action: 'allow' };
      },
      { timeoutMs: 10_000 },
    );
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('completed');
    const missing = blocks(t.of('subtask', 'antigravity')[0], 'missing_inputs')[0]?.body ?? '';
    expect(missing).toContain('API contract');
    expect(missing).toMatch(/not finished|still running/i);
    expect(t.of('converge')[0]!.prompt).toContain('DRAFT_claude');
  });

  it('still runs a team when the plan names no subtasks', async () => {
    const t = await boot((call) =>
      call.phase === 'plan' ? planReply(basePlan({ subtasks: [] })) : undefined,
    );
    const run = await t.run({ mode: 'collaborate' });

    expect(run.status).toBe('completed');
    expect(t.of('subtask')).toHaveLength(3);
    expect(t.server.repo.listWorkItemsByRun(run.id).map((w) => w.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
  });

  it('marks subtasks that never started as skipped when the run is stopped', async () => {
    const t = await boot((call) => (call.phase === 'plan' ? chain() : undefined));
    t.server.hooks.onBeforeAdapterCall('stop-in-first', async (ctx) => {
      if (ctx.roundKind === 'subtask') void t.server.engine.stopRun(ctx.runId);
      return { action: 'allow' };
    });
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('aborted');
    expect(t.of('subtask').length).toBeLessThanOrEqual(1);
    const items = t.server.repo.listWorkItemsByRun(run.id);
    expect(items.slice(1).map((w) => w.status)).toEqual(['skipped', 'skipped']);
  });
});

describe('steering notes', () => {
  const NOTE = 'STEER_NOTE use Postgres, not MySQL';

  function expectSteered(call: Captured | undefined): void {
    expect(call).toBeDefined();
    expect(blocks(call, 'user_steer')[0]?.body).toContain(NOTE);
    expect(call!.system).toMatch(/<user_steer[^>]*>[^.]*user's own instruction/i);
    expect(call!.system).toMatch(/overrides/i);
  }

  it('reaches every later Collaborate phase, including revision and the lead', async () => {
    const t = await boot((call) =>
      call.phase === 'review' && call.provider === 'grok'
        ? reviewReply({ criticalGap: true, gaps: ['s2 is incomplete'] }, 'Fix s2.')
        : undefined,
    );
    const sent = t.steerDuring('team_plan', NOTE);
    await t.run({ mode: 'collaborate' });
    expect(sent.appliedTo).toBe('specialists');
    const later = [
      ...t.of('subtask'),
      ...t.of('review'),
      ...t.of('revision'),
      ...t.of('converge'),
    ];
    expect(later).toHaveLength(8);
    later.forEach(expectSteered);
    expect(t.of('plan')[0]!.system).not.toMatch(/user_steer/);
    expect(t.steerEvents()).toEqual(['specialists']);
  });

  it('reaches the reviser when sent during review', async () => {
    const t = await boot((call) =>
      call.phase === 'review' && call.provider === 'grok'
        ? reviewReply({ criticalGap: true, gaps: ['s2 is incomplete'] }, 'Fix s2.')
        : undefined,
    );
    const sent = t.steerDuring('team_review', NOTE);
    await t.run({ mode: 'collaborate' });
    expect(sent.appliedTo).toBe('converge');
    expectSteered(t.of('revision')[0]);
    expectSteered(t.of('converge')[0]);
  });

  it('reaches subtasks that are still waiting and says so', async () => {
    const t = await boot((call) =>
      call.phase === 'plan'
        ? planReply(
            basePlan({
              subtasks: [
                subtask('s1', 'Contract', 'claude'),
                subtask('s2', 'Implementation', 'antigravity', ['s1']),
              ],
            }),
          )
        : undefined,
    );
    const sent = t.steerDuring('subtask', NOTE);
    await t.run({ mode: 'collaborate' });
    expect(sent.appliedTo).toBe('specialists');
    expect(t.of('subtask', 'claude')[0]!.prompt).not.toContain(NOTE);
    expectSteered(t.of('subtask', 'antigravity')[0]);
    expect(t.steerEvents()).toEqual(['specialists']);
  });

  it('reports review when no subtask is left to start', async () => {
    const t = await boot();
    const sent = t.steerDuring('subtask', NOTE);
    await t.run({ mode: 'collaborate' });
    expect(sent.appliedTo).toBe('review');
    expectSteered(t.of('review')[0]);
    expectSteered(t.of('converge')[0]);
    expect(t.steerEvents()).toEqual(['review']);
  });

  it('reaches the answer when the plan chooses one model', async () => {
    const t = await boot((call) =>
      call.phase === 'plan'
        ? planReply({ goal: 'Quick', execution: 'solo', soloAgent: 'grok', subtasks: [] })
        : undefined,
    );
    t.steerDuring('team_plan', NOTE);
    await t.run({ mode: 'collaborate' });
    const solo = t.of('direct')[0];
    expect(solo?.provider).toBe('grok');
    expectSteered(solo);
    expect(t.steerEvents()).toEqual(['converge']);
  });

  it('reaches both the critics and the moderator in Council, with the round nonce', async () => {
    const t = await boot();
    const sent = t.steerDuring('independent', NOTE);
    await t.run({ mode: 'council' });
    expect(sent.appliedTo).toBe('r2');
    expect(t.of('critique')).toHaveLength(3);
    t.of('critique').forEach(expectSteered);
    expectSteered(t.of('synthesis')[0]);
    expect(t.steerEvents()).toEqual(['r2']);
  });

  it('keeps every note, in order, for the moderator', async () => {
    const t = await boot();
    t.steerDuring('independent', NOTE);
    const second = t.steerDuring('critique', 'SECOND_NOTE keep it short');
    await t.run({ mode: 'council' });
    expect(second.appliedTo).toBe('synthesis');
    const body = blocks(t.of('synthesis')[0], 'user_steer')[0]?.body ?? '';
    expect(body.indexOf(NOTE)).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('SECOND_NOTE')).toBeGreaterThan(body.indexOf(NOTE));
  });

  const relay = PROVIDERS.map((agentId, i) => ({ agentId, role: `Step ${i + 1}` }));

  it('reaches every later Relay step', async () => {
    const t = await boot();
    const sent = t.steerDuring('relay_step', NOTE);
    await t.run({ mode: 'relay', relay });
    expect(sent.appliedTo).toBe('next_step');
    const [first, second, third] = t.of('relay');
    expect(first!.prompt).not.toContain(NOTE);
    expectSteered(second);
    expectSteered(third);
    expect(t.steerEvents()).toEqual(['next_step']);
  });

  it('defers a note sent during the last Relay step to the next turn', async () => {
    const t = await boot();
    t.server.hooks.onBeforeAdapterCall('steer-last', async (ctx) => {
      if (ctx.roundKind === 'relay_step' && ctx.provider === 'grok') {
        const res = await t.server.engine.interject(ctx.runId, NOTE, 'steer');
        expect(res.appliedTo).toBe('next_round');
      }
      return { action: 'allow' };
    });
    await t.run({ mode: 'relay', relay });
    expect(t.of('relay')).toHaveLength(3);
    expect(t.steerEvents()).toEqual([]);
  });

  it('reaches the resumed step when sent while a Relay is paused', async () => {
    const t = await boot();
    let failing = true;
    t.failWhen((ctx) => failing && ctx.provider === 'claude' && ctx.roundKind === 'relay_step');
    const run = await t.run({ mode: 'relay', relay });
    expect(run.status).toBe('paused_on_error');
    const res = await t.server.engine.interject(run.id, NOTE, 'steer');
    expect(res.appliedTo).toBe('next_step');
    failing = false;
    await t.server.engine.resumeRelay(run.id, 'retry');
    await t.server.engine.waitForRun(run.id);
    expectSteered(t.of('relay', 'claude')[0]);
    expectSteered(t.of('relay', 'grok')[0]);
    expect(t.steerEvents()).toEqual(['next_step']);
  });
});

describe('council +1 round', () => {
  it('works from the original answers, the critiques, and the synthesis being challenged', async () => {
    const t = await boot((call) => {
      const n = call.phase === 'critique' ? t.of('critique', call.provider).length : 0;
      if (call.phase === 'critique') {
        return `CRITIQUE${n}_${call.provider}\n\n\`\`\`ai-collab-verdict\n{"stance":"${n === 1 ? 'kept' : 'revised'}","confidence":0.7}\n\`\`\``;
      }
      if (call.phase === 'synthesis') return `SYNTHESIS${t.of('synthesis').length}`;
      return undefined;
    });
    const run = await t.run({ mode: 'council' });
    await t.server.engine.runAnotherRound(run.id, 'CHALLENGE the recommendation');
    await t.server.engine.waitForRun(run.id);

    const rebuttals = t.of('critique').slice(3);
    expect(rebuttals).toHaveLength(3);
    for (const call of rebuttals) {
      expect(blocks(call, 'your_round1_draft')[0]?.body).toBe(`ORIGINAL_${call.provider}`);
      const own = blocks(call, 'your_last_critique')[0];
      expect(own?.body).toBe(`CRITIQUE1_${call.provider}`);
      expect(own?.attrs).toContain('round="2"');
      expect(blocks(call, 'previous_synthesis')[0]?.body).toContain('SYNTHESIS1');
      const peers = blocks(call, 'peer_output');
      for (const peer of PROVIDERS.filter((p) => p !== call.provider)) {
        const answer = peers.find((b) => b.body === `ORIGINAL_${peer}`);
        const critique = peers.find((b) => b.body === `CRITIQUE1_${peer}`);
        const label = answer?.attrs.match(/id="(proposal_[A-Z])"/)?.[1];
        expect(label).toBeDefined();
        expect(critique?.attrs).toContain(`id="${label}_critique_round2"`);
      }
      expect(blocks(call, 'user_steer')[0]?.body).toContain('CHALLENGE the recommendation');
      expect(call.system).toContain('Round 4');
      expect(call.system).not.toMatch(/You are in Round 2/);
    }

    const synthesis = t.of('synthesis')[1]!;
    for (const provider of PROVIDERS) {
      expect(blockWithId(synthesis, `${provider}_round1`)).toBe(`ORIGINAL_${provider}`);
      expect(blockWithId(synthesis, `${provider}_round2`)).toBe(`CRITIQUE1_${provider}`);
      expect(blockWithId(synthesis, `${provider}_round4`)).toBe(`CRITIQUE2_${provider}`);
    }
    expect(blocks(synthesis, 'previous_synthesis')[0]?.body).toContain('SYNTHESIS1');
    expect(blocks(synthesis, 'user_steer')[0]?.body).toContain('CHALLENGE the recommendation');
    expect(synthesis.prompt).toContain('Stances: kept=0, revised=3, merged=0');
    const rounds = t.server.repo.listRounds(run.id).map((r) => [r.roundIndex, r.roundKind]);
    expect(rounds).toEqual([
      [1, 'independent'],
      [2, 'critique'],
      [3, 'synthesis'],
      [4, 'rebuttal'],
      [5, 'synthesis'],
    ]);
  });

  it('keeps notes from the first pass in the extra round', async () => {
    const t = await boot();
    t.steerDuring('independent', 'EARLY_NOTE');
    const run = await t.run({ mode: 'council' });
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    for (const call of [...t.of('critique').slice(3), t.of('synthesis')[1]!]) {
      expect(blocks(call, 'user_steer')[0]?.body).toContain('EARLY_NOTE');
    }
  });

  it('translates anonymous proposal labels for the next reader', async () => {
    const t = await boot((call) => {
      if (call.phase !== 'critique') return undefined;
      const claudeLabel = blocks(call, 'peer_output')
        .find((b) => b.body.startsWith('ORIGINAL_claude'))
        ?.attrs.match(/proposal_[A-Z]/)?.[0];
      return claudeLabel
        ? `${call.provider} says ${claudeLabel} is wrong.`
        : `${call.provider} stands by its answer.`;
    });
    const run = await t.run({ mode: 'council' });
    const first = t.of('synthesis')[0];
    expect(blockWithId(first, 'grok_round2')).toBe('grok says Claude is wrong.');
    expect(blockWithId(first, 'antigravity_round2')).toBe('antigravity says Claude is wrong.');

    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    const rebuttal = t.of('critique', 'antigravity')[1]!;
    const labels = Object.fromEntries(
      blocks(rebuttal, 'peer_output').map((b) => [b.body, b.attrs.match(/id="([^"]+)"/)![1]!]),
    );
    const claudeLabel = labels.ORIGINAL_claude!;
    expect(claudeLabel).toMatch(/^proposal_[A-Z]$/);
    expect(labels[`grok says ${claudeLabel} is wrong.`]).toMatch(/_critique_round2$/);
    const claude = t.of('critique', 'claude')[1]!;
    expect(claude.prompt).toContain('grok says your original answer is wrong.');
  });

  it('labels every round when synthesis is run again by hand', async () => {
    const t = await boot((call) =>
      call.phase === 'critique'
        ? `CRITIQUE${t.of('critique', call.provider).length}_${call.provider}`
        : undefined,
    );
    const run = await t.run({ mode: 'council' });
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    await t.server.engine.synthesize(run.id, 'grok');
    await t.server.engine.waitForRun(run.id);
    const manual = t.of('synthesis', 'grok')[0];
    for (const provider of PROVIDERS) {
      expect(blockWithId(manual, `${provider}_round2`)).toBe(`CRITIQUE1_${provider}`);
      expect(blockWithId(manual, `${provider}_round4`)).toBe(`CRITIQUE2_${provider}`);
    }
  });
});

describe('council and relay draft size', () => {
  const long = `HEAD ${'x'.repeat(5000)} MIDDLE ${'y'.repeat(5000)} TAIL`;

  it('passes long answers on in full while they fit', async () => {
    const council = await boot((call) => (call.phase === 'r1' ? long : undefined));
    await council.run({ mode: 'council' });
    for (const call of [...council.of('critique'), ...council.of('synthesis')]) {
      expect(countOf(call.prompt, 'MIDDLE')).toBe(3);
    }
    const relay = await boot((call) => (call.phase === 'relay' ? long : undefined));
    await relay.run({
      mode: 'relay',
      relay: PROVIDERS.map((agentId, i) => ({ agentId, role: `Step ${i + 1}` })),
    });
    expect(countOf(relay.of('relay')[2]!.prompt, 'MIDDLE')).toBe(2);
  });

  it('trims them to the context budget when they do not', async () => {
    const env = { CONTEXT_BUDGET_TOKENS: '4000' };
    const council = await boot((call) => (call.phase === 'r1' ? long : undefined), env);
    await council.run({ mode: 'council' });
    for (const call of [...council.of('critique'), ...council.of('synthesis')]) {
      expect(call.prompt.length).toBeLessThanOrEqual(16_000);
      expect(countOf(call.prompt, 'TAIL')).toBe(3);
    }
  });
});

describe('planner prompt', () => {
  it('offers a solo answer and explains that independent subtasks cannot see each other', async () => {
    const t = await boot();
    await t.run({ mode: 'collaborate' });
    const { system } = t.of('plan')[0]!;
    expect(system).toContain('"execution":"solo"');
    expect(system).toContain('"soloAgent"');
    expect(system).toContain('"execution":"team"');
    expect(system).toMatch(/one (model|agent) can answer/i);
    expect(system).toMatch(/at the same time/i);
    expect(system).toMatch(/cannot see each other/i);
    expect(system).toMatch(/dependsOn/);
  });
});

describe('collaborate final step failure', () => {
  it('keeps the assembled sections, with attributed patches, as the deliverable', async () => {
    const t = await boot((call) =>
      call.phase === 'review' && call.provider === 'grok'
        ? reviewReply({ patchedSections: [{ section: 's1', patch: 'PATCH_BODY' }] }, 'ok')
        : undefined,
    );
    t.failWhen((ctx) => ctx.roundKind === 'team_converge');
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('completed_degraded');
    for (const provider of PROVIDERS) expect(run.artifactMd).toContain(`DRAFT_${provider}`);
    expect(run.artifactMd).toMatch(/Grok[^\n]*\n+PATCH_BODY/);
  });
});
