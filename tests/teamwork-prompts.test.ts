import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAgyPrintPrompt } from '../src/server/adapters/antigravity.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { startServer } from '../src/server/index.js';
import type {
  AdapterTurnRequest,
  CouncilConfig,
  ProviderId,
  RunRecord,
  TeamPlan,
} from '../src/shared/types.js';

const UNCLEAR_PROMPT = "Let's work together on my wedding, USER_PROMPT and so on";
const PROVIDERS: ProviderId[] = ['antigravity', 'claude', 'grok'];
const NONCE = '[a-f0-9]{32}';
/** Linux refuses to start a process when one argument is this long. */
/** Linux limits a single argument; macOS all of them together. */
const MAX_AGY_ARG_BYTES = (process.platform === 'linux' ? 128 : 1024) * 1024;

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
  | 'route'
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
  if (/routing classifier/i.test(system)) return 'route';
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
    case 'route':
      return JSON.stringify({
        outcome: 'team',
        resolvedMode: 'collaborate',
        agents: PROVIDERS,
        taskClass: 'other',
        confidence: 0.8,
        reason: 'Several deliverables',
      });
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
      /** 'auto' sends an unclear prompt, so the classifier decides that a team is needed. */
      routing?: 'auto' | 'manual';
      content?: string;
      agents?: ProviderId[];
      relay?: Array<{ agentId: ProviderId; role: string }>;
      council?: Partial<CouncilConfig>;
    }): Promise<RunRecord> {
      const { run } = await server.engine.startRun({
        threadId: thread.id,
        content:
          opts.content ??
          (opts.routing === 'auto' ? UNCLEAR_PROMPT : 'USER_PROMPT design a login service'),
        mode: opts.mode,
        routing: opts.routing ?? 'manual',
        selectedAgents: opts.agents ?? PROVIDERS,
        ...(opts.relay ? { relayConfig: opts.relay } : {}),
        ...(opts.council ? { councilConfig: opts.council } : {}),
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

function nonceOf(call: Captured): string {
  return call.system.match(new RegExp(`nonce="(${NONCE})"`))?.[1] ?? 'missing';
}

/** The body of every fenced block that carries the call's own nonce. */
function blocks(call: Captured | undefined, tag: string): Array<{ attrs: string; body: string }> {
  if (!call) return [];
  const nonce = nonceOf(call);
  const re = new RegExp(`<${tag}((?: [a-z_]+="[^"]*")*)>\\n([\\s\\S]*?)\\n</${tag}>`, 'g');
  return [...call.prompt.matchAll(re)]
    .map((m) => ({ attrs: m[1] ?? '', body: m[2] ?? '' }))
    .filter((b) => b.attrs.includes(`nonce="${nonce}"`));
}

function blockWithId(call: Captured | undefined, id: string): string | undefined {
  return blocks(call, 'peer_output').find((b) => b.attrs.includes(`id="${id}"`))?.body;
}

/** What a block's `labels` attribute says the author's own proposal labels stand for. */
function labelsOf(block: { attrs: string } | undefined): Record<string, string> | null {
  const value = block?.attrs.match(/ labels="([^"]*)"/)?.[1];
  return value === undefined
    ? null
    : Object.fromEntries(value.split('; ').map((pair) => pair.split('=') as [string, string]));
}

/** The label under which a Council critic was shown a peer's original answer. */
function labelFor(call: Captured, peer: ProviderId): string {
  return (
    blocks(call, 'peer_output')
      .find((b) => b.body === `ORIGINAL_${peer}`)
      ?.attrs.match(/id="([^"]+)"/)?.[1] ?? 'missing'
  );
}

function verdictReply(prose: string, verdict: Record<string, unknown>): string {
  return `${prose}\n\n\`\`\`ai-collab-verdict\n${JSON.stringify(verdict)}\n\`\`\``;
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

  it('revises every section when a critical gap names none of them', async () => {
    const t = await boot((call) => {
      if (call.phase !== 'review') return undefined;
      if (call.provider === 'grok') {
        return reviewReply({ criticalGap: true, gaps: ['Nothing covers data retention'] }, 'See gap.');
      }
      return call.provider === 'claude' ? reviewReply({ gaps: ['s2 has a typo'] }, 'Nit.') : undefined;
    });
    await t.run({ mode: 'collaborate' });
    expect(
      t
        .of('revision')
        .map((c) => c.provider)
        .sort(),
    ).toEqual(PROVIDERS);
  });

  it('revises an input before the section that builds on it', async () => {
    const t = await boot((call) => {
      if (call.phase === 'plan') {
        return planReply(
          basePlan({
            subtasks: [
              subtask('s1', 'Implementation', 'antigravity', ['s2']),
              subtask('s2', 'API contract', 'claude'),
            ],
          }),
        );
      }
      return call.phase === 'review' && call.provider === 'claude'
        ? reviewReply({ criticalGap: true, gaps: ['Nothing covers data retention'] }, 'See gap.')
        : undefined;
    });
    await t.run({ mode: 'collaborate' });
    expect(t.of('revision').map((c) => c.provider)).toEqual(['claude', 'antigravity']);
    expect(blockWithId(t.of('revision', 'antigravity')[0], 'claude_s2')).toBe('REVISED_claude');
  });

  it('leaves out what a reviewer wrote before its review failed', async () => {
    const t = await boot((call) => {
      if (call.phase !== 'review') return undefined;
      return call.provider === 'grok'
        ? `HALF_REVIEW ${'and more '.repeat(1000)}`
        : reviewReply({}, `Fine by ${call.provider}.`);
    });
    t.server.hooks.onBeforeAdapterCall('break-off-review', (ctx) => {
      if (ctx.provider === 'grok' && ctx.roundKind === 'team_review') {
        (t.server.adapters.getAdapter('grok') as MockProviderAdapter).setFaultOptions({
          failWithCode: 'CLI_EXIT_NONZERO',
          failAfterChars: 4000,
        });
      }
      return { action: 'allow' };
    });
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('completed_degraded');
    const partial = t.server.repo
      .listMessagesByRun(run.id)
      .find((m) => m.kind === 'team_review' && m.agentId === 'grok');
    expect(partial?.content).toContain('HALF_REVIEW');
    const converge = t.of('converge')[0]!;
    expect(converge.prompt).toContain('Fine by claude.');
    expect(converge.prompt).not.toContain('HALF_REVIEW');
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

describe('collaborate reviewers', () => {
  const onlyClaude = basePlan({ subtasks: [subtask('s1', 'Everything', 'claude')] });

  it('has the teammates review when one agent wrote everything', async () => {
    const t = await boot((call) => (call.phase === 'plan' ? planReply(onlyClaude) : undefined));
    const run = await t.run({ mode: 'collaborate' });
    expect(t.of('review').map((c) => c.provider).sort()).toEqual(['antigravity', 'grok']);
    expect(blockWithId(t.of('review', 'grok')[0], 'claude_s1')).toContain('DRAFT_claude');
    expect(run.status).toBe('completed');
  });

  it('does not ask an agent whose own subtask just failed', async () => {
    const plan = basePlan({
      subtasks: [subtask('s1', 'One', 'claude'), subtask('s2', 'Two', 'grok')],
    });
    const t = await boot((call) => (call.phase === 'plan' ? planReply(plan) : undefined));
    t.failWhen((ctx) => ctx.provider === 'grok');
    await t.run({ mode: 'collaborate' });
    expect(t.of('review').map((c) => c.provider)).toEqual(['antigravity']);
  });

  it('falls back to the author when no teammate is left', async () => {
    const plan = basePlan({
      subtasks: [subtask('s1', 'One', 'claude'), subtask('s2', 'Two', 'grok')],
    });
    const t = await boot((call) => (call.phase === 'plan' ? planReply(plan) : undefined));
    t.failWhen((ctx) => ctx.provider === 'grok');
    await t.run({ mode: 'collaborate', agents: ['claude', 'grok'] });
    expect(t.of('review').map((c) => c.provider)).toEqual(['claude']);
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

  it('gives every turn its own nonce, also when one reads what another wrote', async () => {
    const t = await boot((call) => {
      if (call.phase === 'plan') return chain();
      return call.phase === 'review' && call.provider === 'grok'
        ? reviewReply({ criticalGap: true, gaps: ['Nothing covers data retention'] }, 'See gap.')
        : undefined;
    });
    await t.run({ mode: 'collaborate' });
    expect(t.of('subtask')).toHaveLength(3);
    expect(t.of('revision')).toHaveLength(3);
    const nonces = t.calls
      .filter((c) => c.phase !== 'direct')
      .map((c) => `${nonceOf(c)} ${c.phase} ${c.provider}`);
    expect(nonces.join()).not.toContain('missing');
    expect(new Set(nonces.map((n) => n.slice(0, 32))).size).toBe(nonces.length);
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

describe('collaborate plan with unusable subtasks', () => {
  it('runs what is left and marks the run degraded', async () => {
    const plan = basePlan();
    const t = await boot((call) =>
      call.phase === 'plan'
        ? planReply({
            ...plan,
            subtasks: [plan.subtasks[0], plan.subtasks[1], { ...plan.subtasks[2], owner: 'nobody' }],
          })
        : undefined,
    );
    const run = await t.run({ mode: 'collaborate' });
    expect(t.of('subtask')).toHaveLength(2);
    expect(run.status).toBe('completed_degraded');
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
    expect(t.steerEvents()).toEqual(['revision']);
  });

  it('announces the lead when a note sent during review meets no revision', async () => {
    const t = await boot();
    const sent = t.steerDuring('team_review', NOTE);
    await t.run({ mode: 'collaborate' });
    expect(sent.appliedTo).toBe('converge');
    expect(t.of('revision')).toHaveLength(0);
    expect(t.steerEvents()).toEqual(['converge']);
  });

  it('announces the subtask when a re-run sees the note before the review does', async () => {
    const t = await boot();
    const sent = t.steerDuring('subtask', NOTE);
    t.failWhen((ctx) => ctx.provider === 'grok' && ctx.roundKind === 'subtask');
    await t.run({ mode: 'collaborate' });
    expect(sent.appliedTo).toBe('review');
    const rerun = t.of('subtask', 'claude').find((c) =>
      blocks(c, 'your_subtask')[0]?.body.includes('Do s3.'),
    );
    expectSteered(rerun);
    expectSteered(t.of('review')[0]);
    expect(t.steerEvents()).toEqual(['specialists']);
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
    await t.run({ mode: 'parallel', routing: 'auto' });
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

describe('interrupts and skipped steps', () => {
  it('does not replay the text of an interrupt as a note', async () => {
    const t = await boot();
    let sent = false;
    t.server.hooks.onBeforeAdapterCall('interrupt', async (ctx) => {
      if (ctx.roundKind === 'critique' && !sent) {
        sent = true;
        await t.server.engine.interject(ctx.runId, 'INTERRUPT_TEXT stop now', 'interrupt');
      }
      return { action: 'allow' };
    });
    const run = await t.run({ mode: 'council' });
    expect(run.status).toBe('aborted');
    await t.server.engine.runAnotherRound(run.id, 'EXTRA_NOTE');
    await t.server.engine.waitForRun(run.id);
    const later = [...t.of('critique').slice(-3), t.of('synthesis')[0]!];
    expect(later).toHaveLength(4);
    for (const call of later) {
      expect(blocks(call, 'user_steer')[0]?.body).toContain('EXTRA_NOTE');
      expect(call.prompt).not.toContain('INTERRUPT_TEXT');
    }
  });

  it('leaves a note to the next turn when the paused step it waited for is skipped', async () => {
    const t = await boot();
    const note = 'LATE_NOTE use Postgres';
    t.failWhen((ctx) => ctx.provider === 'grok' && ctx.roundKind === 'relay_step');
    const relay = PROVIDERS.map((agentId, i) => ({ agentId, role: `Step ${i + 1}` }));
    const run = await t.run({ mode: 'relay', relay });
    expect(run.status).toBe('paused_on_error');
    await t.server.engine.interject(run.id, note, 'steer');
    await t.server.engine.resumeRelay(run.id, 'skip');
    await t.server.engine.waitForRun(run.id);
    expect(t.of('relay').some((c) => c.prompt.includes(note))).toBe(false);
    expect(t.steerEvents()).toEqual([]);

    await t.run({ mode: 'parallel', agents: ['claude'], content: 'And now?' });
    expect(t.of('direct').at(-1)!.prompt).toContain(note);
  });
});

describe('council proposal labels', () => {
  const content =
    'The vendor sent Proposal A (EUR 10k, see proposal_A.md) and Proposal B (EUR 14k). Which should we sign?';
  const written = (provider: ProviderId) =>
    `${provider}: Proposal A is cheaper than Proposal B, and proposal_A.md is unsigned.`;

  for (const anonymizePeers of [true, false]) {
    it(`passes critiques on word for word when anonymizePeers is ${anonymizePeers}`, async () => {
      const t = await boot((call) =>
        call.phase === 'critique' ? written(call.provider) : undefined,
      );
      const run = await t.run({ mode: 'council', content, council: { anonymizePeers } });
      await t.server.engine.runAnotherRound(run.id);
      await t.server.engine.waitForRun(run.id);

      for (const synthesis of t.of('synthesis')) {
        for (const provider of PROVIDERS) {
          expect(blockWithId(synthesis, `${provider}_round2`)).toBe(written(provider));
        }
      }
      for (const call of t.of('critique').slice(3)) {
        expect(blocks(call, 'your_last_critique')[0]?.body).toBe(written(call.provider));
        for (const peer of PROVIDERS.filter((p) => p !== call.provider)) {
          expect(blockWithId(call, `${labelFor(call, peer)}_critique_round2`)).toBe(written(peer));
        }
      }
      if (!anonymizePeers) {
        const prompts = [...t.of('synthesis'), ...t.of('critique')];
        expect(prompts.some((c) => /labels=/.test(`${c.system}\n${c.prompt}`))).toBe(false);
      }
    });
  }

  it('tells the next reader whom the labels in a critique stand for', async () => {
    const t = await boot((call) => {
      if (call.phase !== 'critique') return undefined;
      const label = labelFor(call, 'claude');
      return label === 'missing' ? 'I stand by my answer.' : `${label} is wrong.`;
    });
    const run = await t.run({ mode: 'council' });
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);

    for (const synthesis of t.of('synthesis')) {
      expect(synthesis.system).toMatch(/labels attribute/i);
      for (const critic of ['grok', 'antigravity'] as const) {
        const block = blocks(synthesis, 'peer_output').find((b) =>
          b.attrs.includes(`id="${critic}_round2"`),
        );
        const label = labelFor(t.of('critique', critic)[0]!, 'claude');
        expect(block?.body).toBe(`${label} is wrong.`);
        expect(labelsOf(block)?.[label]).toBe('claude');
      }
      expect(labelsOf(blocks(synthesis, 'peer_output')[0])).toBeNull();
    }

    const firstLabel = labelFor(t.of('critique', 'grok')[0]!, 'claude');
    const grokBlock = (call: Captured) =>
      blocks(call, 'peer_output').find((b) =>
        b.attrs.includes(`id="${labelFor(call, 'grok')}_critique_round2"`),
      );
    const antigravity = t.of('critique', 'antigravity')[1]!;
    expect(antigravity.system).toMatch(/labels attribute/i);
    expect(labelsOf(grokBlock(antigravity))?.[firstLabel]).toBe(
      `your ${labelFor(antigravity, 'claude')}`,
    );
    expect(antigravity.prompt).not.toMatch(/labels="[^"]*(claude|grok|antigravity)/i);
    const claude = t.of('critique', 'claude')[1]!;
    expect(labelsOf(grokBlock(claude))?.[firstLabel]).toBe('you');

    const grok = t.of('critique', 'grok')[1]!;
    const own = blocks(grok, 'your_last_critique')[0];
    expect(own?.body).toBe(`${firstLabel} is wrong.`);
    expect(labelsOf(own)?.[firstLabel]).toBe(`your ${labelFor(grok, 'claude')}`);
  });

  it('gives no labels for a critique that was written again', async () => {
    const t = await boot();
    const run = await t.run({ mode: 'council' });
    const critique = t.server.repo
      .listMessagesByRun(run.id)
      .find((m) => m.kind === 'critique' && m.agentId === 'grok')!;
    await t.server.engine.retryMessage(critique.id);
    await expect
      .poll(() => t.of('critique').length === 4 && !t.server.repo.getActiveRun(t.threadId))
      .toBe(true);
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    const byId = (id: string) =>
      blocks(t.of('synthesis')[1], 'peer_output').find((b) => b.attrs.includes(`id="${id}"`));
    expect(byId('grok_round2')).toBeDefined();
    expect(labelsOf(byId('grok_round2'))).toBeNull();
    expect(labelsOf(byId('claude_round2'))).not.toBeNull();
  });

  for (const anonymizePeers of [true, false]) {
    it(`credits the agent when a verdict cites a critique block (anonymizePeers ${anonymizePeers})`, async () => {
      const t = await boot((call) => {
        if (call.phase !== 'critique' || t.of('critique', call.provider).length < 2) return undefined;
        const [first, second] = PROVIDERS.filter((p) => p !== call.provider).map(
          (peer) => labelFor(call, peer),
        );
        return verdictReply(`SECOND_${call.provider}`, {
          stance: 'revised',
          refuted_by: `${first}_critique_round2`,
          ranking: [`${first}_critique_round2`, first, second, 'self'],
          confidence: 0.6,
        });
      });
      const run = await t.run({ mode: 'council', council: { anonymizePeers } });
      await t.server.engine.runAnotherRound(run.id);
      await t.server.engine.waitForRun(run.id);

      const verdicts = Object.fromEntries(
        t.server.repo
          .listMessagesByRun(run.id)
          .filter((m) => m.kind === 'critique' && m.content.startsWith('SECOND_'))
          .map((m) => [m.agentId, JSON.parse(m.parsedVerdictJson!)]),
      );
      expect(verdicts.claude.refuted_by).toBe('antigravity');
      expect(verdicts.grok.refuted_by).toBe('antigravity');
      expect(verdicts.antigravity.refuted_by).toBe('claude');
      const tally = blocks(t.of('synthesis')[1], 'critique_tally')[0]!.body;
      expect(tally).not.toContain('_critique_round');
      expect(verdicts.grok.ranking).toEqual(['antigravity', 'claude', 'grok']);
      expect(tally).toContain('antigravity=7, claude=6, grok=5');
      expect(t.of('critique', 'grok')[1]!.system).toMatch(/refuted_by and ranking/);
    });
  }

  it('keeps the tally readable with the built-in mock replies', async () => {
    const t = await boot();
    for (const provider of PROVIDERS) {
      (t.server.adapters.getAdapter(provider) as MockProviderAdapter).setFaultOptions({
        customResponse: null,
      });
    }
    const run = await t.run({ mode: 'council' });
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    const critiques = t.server.repo
      .listMessagesByRun(run.id)
      .filter((m) => m.kind === 'critique');
    expect(critiques).toHaveLength(6);
    for (const m of critiques) {
      const { ranking } = JSON.parse(m.parsedVerdictJson!) as { ranking: string[] };
      expect([...ranking].sort()).toEqual(PROVIDERS.filter((p) => p !== m.agentId));
    }
  });
});

describe('council +1 round', () => {
  it('shows the words of the owner on every open page, and hands them on once', async () => {
    const t = await boot();
    const run = await t.run({ mode: 'council' });
    // A note that came after the last step waits for the next round as well.
    const { message: earlier } = await t.server.engine.interject(run.id, 'EARLIER_NOTE', 'steer');
    await t.server.engine.runAnotherRound(run.id, 'OWNER_NOTE');
    await t.server.engine.waitForRun(run.id);

    const note = t.server.repo.listMessagesByRun(run.id).find((m) => m.content === 'OWNER_NOTE')!;
    const events = t.server.repo.listEventsForRun(run.id);
    expect(events.filter((e) => e.type === 'steer.queued').map((e) => e.payload)).toEqual([
      expect.objectContaining({ messageId: earlier!.id, content: 'EARLIER_NOTE' }),
      expect.objectContaining({ messageId: note.id, content: 'OWNER_NOTE' }),
    ]);
    expect(events.filter((e) => e.type === 'steer.applied').map((e) => e.payload.messageIds)).toEqual([
      [note.id, earlier!.id],
    ]);
    expect(blocks(t.of('critique').at(-1)!, 'user_steer')[0]!.body.split('OWNER_NOTE')).toHaveLength(2);
    // Nothing is left that a further round would take again.
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    expect(t.server.repo.listEventsForRun(run.id).filter((e) => e.type === 'steer.applied')).toHaveLength(1);
  });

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

  it('gives a manual synthesis the late notes and the synthesis a later round challenged', async () => {
    const t = await boot((call) =>
      call.phase === 'synthesis' ? `SYNTHESIS${t.of('synthesis').length}` : undefined,
    );
    const run = await t.run({ mode: 'council' });
    t.failWhen((ctx) => ctx.roundKind === 'synthesis' && !manual);
    let manual = false;
    await t.server.engine.runAnotherRound(run.id);
    await t.server.engine.waitForRun(run.id);
    await t.server.engine.interject(run.id, 'LATE_NOTE keep it short', 'steer');
    manual = true;
    await t.server.engine.synthesize(run.id, 'grok');
    await t.server.engine.waitForRun(run.id);
    const call = t.of('synthesis', 'grok')[0]!;
    expect(blocks(call, 'previous_synthesis')[0]?.body).toBe('SYNTHESIS1');
    expect(blocks(call, 'user_steer')[0]?.body).toBe('LATE_NOTE keep it short');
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

  it('keeps earlier turns in the prompt when the drafts alone would fill the budget', async () => {
    const t = await boot(
      (call) => {
        if (call.phase === 'direct') return `EARLIER_ANSWER ${'z'.repeat(1200)}`;
        return call.phase === 'r1' ? 'w'.repeat(12_000) : undefined;
      },
      { CONTEXT_BUDGET_TOKENS: '4000' },
    );
    await t.run({ mode: 'parallel', agents: ['claude'] });
    await t.run({ mode: 'council' });
    for (const call of [...t.of('critique'), ...t.of('synthesis')]) {
      expect(call.prompt).toContain('EARLIER_ANSWER');
      expect(call.prompt.length).toBeLessThanOrEqual(16_000);
    }
  });

  it('keeps a prompt within what one Antigravity CLI argument can hold', async () => {
    const answer = `HEAD ${'\u6587'.repeat(12_000)} TAIL`;
    const t = await boot((call) =>
      call.phase === 'r1' || call.phase === 'critique' ? answer : undefined,
    );
    const { adapters } = t.server;
    const configured = adapters.getConfiguredTransport.bind(adapters);
    adapters.getConfiguredTransport = (id) =>
      id === 'antigravity' ? 'cli-oneshot' : configured(id);
    await t.run({ mode: 'council' });

    const argBytes = (call: Captured) =>
      Buffer.byteLength(
        `--print=${buildAgyPrintPrompt({ prompt: call.prompt, systemPrompt: call.system })}`,
      );
    const synthesis = t.of('synthesis')[0]!;
    expect(countOf(synthesis.prompt, 'HEAD')).toBe(6);
    expect(countOf(synthesis.prompt, 'TAIL')).toBe(6);
    expect(argBytes(synthesis)).toBeLessThan(MAX_AGY_ARG_BYTES);
    expect(argBytes(t.of('critique', 'antigravity')[0]!)).toBeLessThan(MAX_AGY_ARG_BYTES);
    // An agent that reads its prompt from stdin still gets everything.
    expect(countOf(t.of('critique', 'grok')[0]!.prompt, '\u6587')).toBe(36_000);
  });
});

describe('direct answers', () => {
  it('tells each agent which earlier replies are its own', async () => {
    const t = await boot();
    await t.run({ mode: 'parallel', content: 'Write a register each' });
    await t.run({ mode: 'parallel', content: 'What is line 3 of your register?' });
    for (const provider of PROVIDERS) {
      const followUp = t.of('direct', provider)[1]!;
      for (const author of PROVIDERS) {
        expect(followUp.prompt).toContain(`${author}: DIRECT_${author}`);
      }
      expect(followUp.system).toMatch(new RegExp(`labell?ed "${provider}"[^.]*\\byours\\b`));
      for (const other of PROVIDERS.filter((p) => p !== provider)) {
        expect(followUp.system).not.toContain(`"${other}"`);
      }
    }
  });
});

describe('planner prompt', () => {
  it('explains that independent subtasks cannot see each other', async () => {
    const t = await boot();
    await t.run({ mode: 'collaborate' });
    const { system } = t.of('plan')[0]!;
    expect(system).toContain('"execution":"team"');
    expect(system).toMatch(/at the same time/i);
    expect(system).toMatch(/cannot see each other/i);
    expect(system).toMatch(/dependsOn/);
  });

  it('offers a solo answer when the classifier guessed that a team is needed', async () => {
    const t = await boot();
    const run = await t.run({ mode: 'parallel', routing: 'auto' });
    expect(run.mode).toBe('collaborate');
    const { system } = t.of('plan')[0]!;
    expect(system).toContain('"execution":"solo"');
    expect(system).toContain('"soloAgent"');
    expect(system).toContain('"execution":"team"');
    expect(system).toMatch(/one (model|agent) can answer/i);
  });

  it.each([
    { name: 'the user picked Work Together', routing: 'manual' as const, content: 'Plan a party' },
    { name: 'the user asked Auto for the group', routing: 'auto' as const, content: 'Work together on a party plan' },
  ])('does not offer a solo answer when $name', async ({ routing, content }) => {
    const t = await boot();
    const run = await t.run({ mode: 'collaborate', routing, content });
    expect(run.mode).toBe('collaborate');
    expect(t.of('plan')[0]!.system).not.toContain('"solo"');
  });

  it('does not offer a solo answer when the user asked to turn one into a team', async () => {
    const t = await boot();
    const single = await t.run({ mode: 'parallel', agents: ['claude'] });
    const team = await t.server.engine.escalateRunToCollaborate(single.id);
    await t.server.engine.waitForRun(team.id);
    const { system } = t.of('plan')[0]!;
    expect(system).not.toContain('"solo"');
    expect(system).toContain('"execution":"team"');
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

  it('keeps the assembled sections when the lead writes a verdict but no answer', async () => {
    const t = await boot((call) =>
      call.phase === 'converge' ? verdictReply('', { consensus: 'unanimous', confidence: 0.9 }) : undefined,
    );
    const run = await t.run({ mode: 'collaborate' });
    expect(run.status).toBe('completed_degraded');
    for (const provider of PROVIDERS) expect(run.artifactMd).toContain(`DRAFT_${provider}`);
    const final = t.server.repo.listMessagesByRun(run.id).find((m) => m.kind === 'team_converge');
    expect(final).toMatchObject({ status: 'error', errorCode: 'MODEL_NO_ANSWER' });
  });
});
