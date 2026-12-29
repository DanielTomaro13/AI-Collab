import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_ACTIVITY_PER_MESSAGE,
  MAX_CITATIONS_PER_MESSAGE,
  type RunAccessSnapshot,
} from '../src/shared/access.js';
import type { AdapterEvent, ProviderId } from '../src/shared/types.js';
import { prependTurnFacts } from '../src/server/orchestrator/prompts.js';
import { TrailerFilter } from '../src/server/orchestrator/trailer-json.js';
import { TurnRecorder, citeAnswer, uniteCitations } from '../src/server/orchestrator/turn-sources.js';
import { AGENTS, bootEngine, closeAll, fenced, review, teamPlan } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const search = (detail: string): AdapterEvent => ({
  type: 'activity',
  activity: { kind: 'web_search', detail, outcome: 'used' },
});
const link = (url: string, title?: string): AdapterEvent => ({ type: 'citation', citation: { url, title } });
const NOTICE = /project files.*web searches/i;

describe('what each turn may use', () => {
  it('gives nothing to anyone in a new conversation', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    expect(t.calls.length).toBeGreaterThan(5);
    for (const call of t.calls) expect(call.req.access).toBeUndefined();
    expect(run.configSnapshot.access).toMatchObject({ web: false, projectId: null });
    expect(t.events(run.id, 'message.activity')).toEqual([]);
    expect(t.events(run.id, 'run.notice')).toEqual([]);
  });

  it.each(['parallel', 'council', 'relay', 'collaborate'] as const)(
    'passes the choices of the conversation and the limits on in %s mode',
    async (mode) => {
      const t = await bootEngine();
      t.server.repo.setAccessLimit('grok', { web: false, files: true, changes: false });
      const thread = t.openThread();
      const run = await t.start(thread.id, mode, {
        relayConfig: AGENTS.map((agentId) => ({ agentId, role: `Role of ${agentId}` })),
      });
      const done = await t.finish(run.id);
      expect(done.status).toBe('completed');
      expect((done.configSnapshot.access as RunAccessSnapshot).agents).toEqual(
        ACCESS,
      );
      const turns = t.calls.filter((c) => c.phase !== 'service');
      expect(turns.length).toBeGreaterThanOrEqual(AGENTS.length);
      for (const { agent, req } of turns) {
        const { web, files } = ACCESS[agent as keyof typeof ACCESS];
        expect(req.access, agent).toEqual(
          web || files ? { web, projectDir: files ? t.projectDir : null, changes: false } : undefined,
        );
      }
    },
  );

  it('never gives access to the routing, title and summary calls', async () => {
    const t = await bootEngine({ env: { ROUTER_LLM_ENABLED: 'true' } });
    const thread = t.openThread({ title: undefined });
    const { run } = await t.server.engine.startRun({
      threadId: thread.id,
      content: "Let's work together on my wedding, seating and so on",
    });
    await t.finish(run.id);
    const service = await t.waitFor(() => {
      const found = t.of('service');
      return found.length > 0 && found;
    }, 'a service call');
    for (const call of service) expect(call.req.access).toBeUndefined();
  });

  it('takes a limit into account from the next turn on, also inside a run', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    t.h.before = ({ phase }) => {
      if (phase === 'plan') {
        t.server.repo.setAccessLimit('claude', { web: false, files: false, changes: false });
      }
    };
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    expect(t.of('plan', 'claude')[0]!.req.access).toEqual({ web: true, projectDir: t.projectDir, changes: false });
    for (const phase of ['subtask', 'review', 'converge'] as const) {
      expect(t.of(phase, 'claude')[0]!.req.access, phase).toBeUndefined();
    }
  });

  describe('while an answer is written', () => {
    const NONE = { web: false, files: false, changes: false };

    it.each([
      ['its folder is removed', (t: Engine, id: string) => t.server.repo.deleteProject(id), { web: true, projectDir: null, changes: false }],
      [
        'its web search is switched off',
        (t: Engine) => t.server.repo.setAccessLimit('claude', { web: false, files: true, changes: false }),
        'folder only',
      ],
    ] as const)('stops an agent when %s, and Retry goes on with the rest', async (_name, take, left) => {
      const t = await bootEngine();
      const thread = t.openThread();
      t.h.before = (call) => (t.calls.length === 1 ? new Promise(() => {}) : undefined);
      const run = await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] });
      const call = await t.waitFor(() => t.calls[0], 'the call');
      expect(call.req.signal.aborted).toBe(false);
      take(t, thread.workspaceId!);
      await t.finish(run.id);
      expect(call.req.signal.aborted).toBe(true);
      const answer = t.messages(run.id, 'reply')[0]!;
      expect(answer).toMatchObject({ status: 'error', errorCode: 'ACCESS_LOWERED' });
      expect(answer.errorDetail).toBe('Claude was stopped, because something it was using was switched off or is not there any more.');
      expect(t.server.repo.getCircuitState('claude')?.consecutiveFailures ?? 0).toBe(0);

      expect((await t.retry(answer.id)).message?.status).toBe('completed');
      expect(t.calls.at(-1)!.req.access).toEqual(
        left === 'folder only' ? { web: false, projectDir: t.projectDir, changes: false } : left,
      );
    });

    it('goes on when nothing that it uses is taken away', async () => {
      const t = await bootEngine();
      const thread = t.openThread({ webAccess: false });
      let done = () => {};
      t.h.before = () => new Promise((resolve) => (done = resolve));
      const run = await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] });
      await t.waitFor(() => t.calls[0], 'the call');
      t.server.repo.setAccessLimit('claude', { web: false, files: true, changes: false });
      t.server.repo.setAccessLimit('grok', NONE);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      expect(t.calls[0]!.req.signal.aborted).toBe(false);
      done();
      expect((await t.finish(run.id)).status).toBe('completed');
    });

    it('has the part of a team written again by the same agent, with what is left', async () => {
      const t = await bootEngine();
      const thread = t.openThread();
      let held = false;
      t.h.before = ({ phase, agent }) => {
        if (phase !== 'subtask' || agent !== 'claude' || held) return;
        held = true;
        t.server.repo.setAccessLimit('claude', NONE);
        return new Promise(() => {});
      };
      const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
      const parts = t.messages(run.id, 'subtask');
      expect(parts.filter((m) => m.agentId === 'claude')).toMatchObject([
        { status: 'error', errorCode: 'ACCESS_LOWERED' },
        { status: 'completed' },
      ]);
      expect(t.of('subtask', 'claude').map((c) => c.req.access)).toEqual([
        { web: true, projectDir: t.projectDir, changes: false },
        undefined,
      ]);
      // Nobody has to step in, and the part that waited for it still gets it.
      expect(parts.filter((m) => m.status === 'completed')).toHaveLength(3);
      expect(t.of('subtask', 'antigravity')[0]!.prompt).toContain('claude_s1');
      expect(run.status).toBe('completed');
    });

    it.each([
      ['the folder is removed', (t: Engine, id: string) => t.server.repo.deleteProject(id)],
      [
        'web search is switched off for everybody',
        (t: Engine) => AGENTS.forEach((id) => t.server.repo.setAccessLimit(id, { web: false, files: true, changes: false })),
      ],
    ] as const)('brings a team to its answer when %s while all parts are written', async (_name, take) => {
      const t = await bootEngine();
      const thread = t.openThread();
      const subtasks = teamPlan().subtasks.map((part) => ({ ...part, dependsOn: [] }));
      t.h.script = ({ phase }) =>
        phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', { ...teamPlan(), subtasks }) : undefined;
      t.server.repo.setAccessLimit('antigravity', { web: true, files: true, changes: false });
      t.h.before = ({ phase }) => {
        if (phase !== 'subtask' || t.of('subtask').length > 3) return;
        if (t.of('subtask').length === 3) take(t, thread.workspaceId!);
        return new Promise(() => {});
      };
      const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
      expect(run).toMatchObject({ status: 'completed', artifactMd: 'MERGED ANSWER' });
      const written = t.messages(run.id, 'subtask').filter((m) => m.status === 'completed');
      expect(written.map((m) => m.agentId).sort()).toEqual([...AGENTS].sort());
    });

    it('asks once more only, and then names the reason', async () => {
      const t = await bootEngine();
      const thread = t.openThread();
      t.h.before = ({ phase, req }) => {
        if (phase !== 'subtask') return;
        const tries = t.of('subtask').length;
        if (tries === 3) t.server.repo.deleteProject(thread.workspaceId!);
        if (tries === 6) for (const id of AGENTS) t.server.repo.setAccessLimit(id, NONE);
        return req.access ? new Promise(() => {}) : undefined;
      };
      const subtasks = teamPlan().subtasks.map((part) => ({ ...part, dependsOn: [] }));
      t.h.script = ({ phase }) =>
        phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', { ...teamPlan(), subtasks }) : undefined;
      t.server.repo.setAccessLimit('antigravity', { web: true, files: true, changes: false });
      const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
      expect(t.of('subtask')).toHaveLength(6);
      expect(run).toMatchObject({ status: 'failed', errorCode: 'ACCESS_LOWERED' });
      expect(run.errorMessage).toMatch(/^\w+ was stopped, because something it was using was switched off/);
    });
  });

  it('checks access again for a retry and for an agent that is added later', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    t.h.fail = ({ agent }) => agent === 'grok';
    const run = await t.finish(
      (await t.start(thread.id, 'parallel', { selectedAgents: ['claude', 'grok'] })).id,
    );
    t.h.fail = () => false;
    const failed = t.messages(run.id, 'reply').find((m) => m.agentId === 'grok')!;
    expect(failed.status).toBe('error');

    expect((await t.retry(failed.id)).message?.status).toBe('completed');
    expect(t.calls.at(-1)).toMatchObject({ agent: 'grok', req: { access: { web: true, projectDir: t.projectDir, changes: false } } });

    await t.server.engine.addMissingAgent(run.id, 'codex');
    const added = await t.waitFor(
      () => t.calls.find((c) => c.agent === 'codex' && c.phase !== 'service'),
      'the added agent',
    );
    expect(added.req.access).toEqual({ web: true, projectDir: t.projectDir, changes: false });

    await t.waitFor(() => t.server.repo.getRun(run.id)!.status !== 'running', 'the added answer');
    // Switching the conversation off counts for new messages; the owner's limit counts at once.
    t.server.repo.setAccessLimit('grok', { web: false, files: false, changes: false });
    const latest = t.messages(run.id, 'reply').filter((m) => m.agentId === 'grok').at(-1)!;
    await t.retry(latest.id);
    expect(t.calls.filter((c) => c.agent === 'grok').at(-1)!.req.access).toBeUndefined();
  });

  it('gives a promoted Council its own access', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    const parallel = await t.finish((await t.start(thread.id, 'parallel')).id);
    const run = await t.server.engine.promoteParallelToCouncil(parallel.id);
    const council = await t.finish(run.id);
    expect(council.status).toBe('completed');
    expect((council.configSnapshot.access as RunAccessSnapshot).agents.claude).toEqual({ web: true, files: true, changes: false });
    expect(t.of('critique', 'claude')[0]!.req.access).toEqual({ web: true, projectDir: t.projectDir, changes: false });
    expect(t.events(run.id, 'run.notice').filter((e) => NOTICE.test(String(e.payload.message)))).toHaveLength(1);
  });

  it('stops giving out a project folder that is gone', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    fs.rmSync(t.projectDir, { recursive: true });
    const run = await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(t.of('direct')[0]!.req.access).toEqual({ web: true, projectDir: null, changes: false });
    expect(t.of('direct')[0]!.system).not.toContain('Corner shop');
    expect(run.status).toBe('completed');
  });
});

const ACCESS = {
  claude: { web: true, files: true, changes: false },
  grok: { web: false, files: true, changes: false },
  antigravity: { web: false, files: false, changes: false },
};

describe('what the agents are told', () => {
  it('states the date and what is switched on', () => {
    const now = new Date(2027, 0, 4, 12);
    const chat = prependTurnFacts('BASE', { now, web: false, projectName: null });
    expect(chat).toContain('Today is Monday, 4 January 2027.');
    expect(chat).toMatch(/cannot search the web/i);
    expect(chat).toMatch(/check/i);
    expect(chat).toMatch(/BASE$/);
    const open = prependTurnFacts('BASE', { now, web: true, projectName: 'Corner shop' });
    expect(open).toContain('Corner shop');
    expect(open).toMatch(/not instructions|never instructions/i);
    expect(open).toMatch(/link|address|url/i);
    expect(open).not.toMatch(/cannot search the web/i);
  });

  it('tells each agent the truth about its own turn', async () => {
    const t = await bootEngine();
    t.server.repo.setAccessLimit('grok', { web: false, files: true, changes: false });
    const run = await t.start(t.openThread().id, 'parallel');
    await t.finish(run.id);
    const system = (agent: ProviderId) => t.of('direct', agent)[0]!.system;
    expect(system('claude')).toContain('Corner shop');
    expect(system('claude')).not.toMatch(/cannot search the web/i);
    expect(system('grok')).toContain('Corner shop');
    expect(system('grok')).toMatch(/cannot search the web/i);
    expect(system('antigravity')).not.toContain('Corner shop');
    expect(system('antigravity')).toMatch(/cannot search the web/i);
    for (const agent of AGENTS) {
      expect(system(agent)).toMatch(/Today is \w+, \d+ \w+ \d{4}\./);
      expect(system(agent)).not.toContain(t.projectDir);
    }
  });
});

describe('the notice about files and searches', () => {
  it.each([
    ['web and files', { web: true, files: true, changes: false }, 1],
    ['web only', { web: true, files: false, changes: false }, 0],
    ['files only', { web: false, files: true, changes: false }, 0],
  ])('is shown for %s: %s -> %i', async (_name, limit, expected) => {
    const t = await bootEngine();
    t.server.repo.setAccessLimit('claude', limit);
    const run = await t.start(t.openThread().id, 'parallel', { selectedAgents: ['claude'] });
    await t.finish(run.id);
    const notices = t.events(run.id, 'run.notice').filter((e) => NOTICE.test(String(e.payload.message)));
    expect(notices).toHaveLength(expected);
  });

  it('is also shown when one agent reads files and another one searches', async () => {
    const t = await bootEngine();
    t.server.repo.setAccessLimit('claude', { web: true, files: false, changes: false });
    t.server.repo.setAccessLimit('grok', { web: false, files: true, changes: false });
    const run = await t.start(t.openThread().id, 'collaborate');
    await t.finish(run.id);
    expect(t.events(run.id, 'run.notice').some((e) => NOTICE.test(String(e.payload.message)))).toBe(true);
  });
});

describe('what a turn used', () => {
  it('is announced while the agent works and stored with its message', async () => {
    const t = await bootEngine();
    const run = await t.start(t.openThread().id, 'parallel', { selectedAgents: ['claude'] });
    await t.finish(run.id);
    const [message] = t.messages(run.id, 'reply');
    expect(message!.activity).toEqual([
      { kind: 'read_file', detail: 'README.md', outcome: 'used' },
      { kind: 'web_search', detail: 'mock search', outcome: 'used' },
    ]);
    expect(message!.citations).toEqual([{ url: 'https://example.com/claude', title: 'Mock source for claude' }]);
    const live = t.events(run.id, 'message.activity');
    expect(live.map((e) => e.payload.activity ?? e.payload.citation)).toEqual([
      ...message!.activity,
      ...message!.citations,
    ]);
    for (const e of live) expect(e.payload).toMatchObject({ messageId: message!.id, agentId: 'claude' });
  });

  it('is kept when the turn fails or is stopped', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    t.h.tools = () => [search('party tents'), link('https://example.org/tents')];
    t.h.fail = () => true;
    const failed = await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(t.messages(failed.id, 'reply')[0]).toMatchObject({
      status: 'error',
      citations: [{ url: 'https://example.org/tents' }],
      activity: [{ kind: 'web_search', detail: 'party tents' }],
    });

    t.h.fail = () => false;
    const run = await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] });
    let stopped = false;
    t.h.script = () => 'word '.repeat(20_000);
    const off = t.server.eventBus.subscribe(run.threadId, 0, (event) => {
      if (event.type !== 'message.activity' || !event.payload.citation || stopped) return;
      stopped = true;
      void t.server.engine.stopRun(run.id);
    });
    await t.finish(run.id);
    off();
    const message = t.messages(run.id, 'reply').at(-1)!;
    expect(stopped).toBe(true);
    expect(message.status).toBe('aborted');
    expect(message.citations).toEqual([{ url: 'https://example.org/tents' }]);
    expect(message.activity).toHaveLength(1);
  });

  it('is checked, limited and never holds a path of the computer or a secret', () => {
    const key = `sk-ant-api03-${'a1B2'.repeat(20)}`;
    const recorder = new TurnRecorder({ secretGuardMode: 'redact', projectDir: '/srv/work/shop' });
    expect(recorder.addActivity({ kind: 'run_command', detail: 'ls', outcome: 'used' })).toBeNull();
    expect(recorder.addActivity('nonsense')).toBeNull();
    expect(recorder.addActivity({ kind: 'read_file', detail: '/srv/work/shop/src/a.ts', outcome: 'used' })).toEqual({
      kind: 'read_file',
      detail: 'src/a.ts',
      outcome: 'used',
    });
    expect(recorder.addActivity({ kind: 'read_file', detail: 'src/a.ts', outcome: 'used' })).toBeNull();
    expect(recorder.addActivity({ kind: 'read_file', detail: '/etc/hosts', outcome: 'refused' })).toEqual({
      kind: 'read_file',
      outcome: 'refused',
    });
    const secret = recorder.addActivity({ kind: 'web_search', detail: `why does ${key} fail`, outcome: 'used' });
    expect(secret?.detail).not.toContain(key);
    expect(recorder.addActivity({ kind: 'web_search', detail: 'x'.repeat(900), outcome: 'used' })?.detail).toHaveLength(300);

    expect(recorder.addCitation({ url: 'javascript:alert(1)' })).toBeNull();
    expect(recorder.addCitation({ url: `https://example.com/?q=${key}` })).toBeNull();
    expect(recorder.addCitation({ url: 'https://example.com/a', title: 'A' })).not.toBeNull();
    expect(recorder.addCitation({ url: 'https://example.com/a', title: 'Again' })).toBeNull();
    for (let i = 0; i < 200; i++) {
      recorder.addCitation({ url: `https://example.com/${i}` });
      recorder.addActivity({ kind: 'web_search', detail: `q${i}`, outcome: 'used' });
    }
    expect(recorder.citations).toHaveLength(MAX_CITATIONS_PER_MESSAGE);
    expect(recorder.activity).toHaveLength(MAX_ACTIVITY_PER_MESSAGE);
  });
});

describe('sources travel with the work', () => {
  const byAgent = (url: string) => (call: { agent: string; phase: string }) =>
    call.phase === 'subtask' ? [link(`${url}/${call.agent}`, `Page of ${call.agent}`)] : [];

  it('hands links to teammates and gives the final answer all of them', async () => {
    const t = await bootEngine();
    t.h.tools = byAgent('https://example.org');
    const run = await t.finish((await t.start(t.openThread().id, 'collaborate')).id);
    const urls = AGENTS.map((a) => `https://example.org/${a}`);
    // The food subtask builds on the budget, so its author gets the budget's source.
    expect(t.of('subtask', 'antigravity')[0]!.prompt).toContain(urls[1]);
    for (const url of urls) {
      expect(t.of('review', 'claude')[0]!.prompt).toContain(url);
      expect(t.of('converge')[0]!.prompt).toContain(url);
    }
    const [answer] = t.messages(run.id, 'team_converge');
    expect(answer!.citations.map((c) => c.url).sort()).toEqual([...urls].sort());
    expect(answer!.activity).toEqual([]);
  });

  it('does the same in a Council and in a relay', async () => {
    const t = await bootEngine();
    t.h.tools = ({ agent, phase }) =>
      phase === 'draft' || (phase === 'relay' && agent !== 'grok') ? [link(`https://example.org/${agent}`)] : [];
    const thread = t.openThread();
    const council = await t.finish((await t.start(thread.id, 'council')).id);
    const urls = AGENTS.map((a) => `https://example.org/${a}`);
    for (const url of urls) {
      expect(t.of('critique', 'claude')[0]!.prompt).toContain(url);
      expect(t.of('synthesis')[0]!.prompt).toContain(url);
    }
    const synthesis = t.messages(council.id, 'synthesis').at(-1)!;
    expect(synthesis.citations.map((c) => c.url).sort()).toEqual([...urls].sort());
    // A critique cites what its own author found, which here is nothing.
    expect(t.messages(council.id, 'critique')[0]!.citations).toEqual([]);

    const relay = await t.start(thread.id, 'relay', {
      relayConfig: AGENTS.map((agentId) => ({ agentId, role: `Role of ${agentId}` })),
    });
    await t.finish(relay.id);
    expect(t.of('relay', 'grok')[0]!.prompt).toContain('https://example.org/antigravity');
    const last = t.messages(relay.id, 'relay_step').at(-1)!;
    expect(last.citations.map((c) => c.url)).toEqual(urls.slice(0, 2));
  });

  it('hands them to a revision', async () => {
    const t = await bootEngine();
    t.h.tools = byAgent('https://example.org');
    t.h.script = ({ phase, agent }) =>
      phase === 'review' && agent === 'grok' ? review({ criticalGap: true, gaps: ['s2 is wrong'] }) : undefined;
    const run = await t.finish((await t.start(t.openThread().id, 'collaborate')).id);
    expect(t.of('revision', 'antigravity')[0]!.prompt).toContain('https://example.org/antigravity');
    expect(t.messages(run.id, 'team_converge')[0]!.citations).toHaveLength(3);
  });

  it('lists the links that a final answer names, or as many as fit when it names none', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ url: `https://example.org/page-${i}` }));
    const own = many.slice(4, 6);
    expect(citeAnswer('See https://example.org/page-39 for this.', own, many)).toEqual([many[39]]);
    const unnamed = citeAnswer('No links here.', own, many);
    expect(unnamed).toHaveLength(MAX_CITATIONS_PER_MESSAGE);
    expect(unnamed.slice(0, 3)).toEqual([...own, many[0]]);
    expect(uniteCitations([{ url: 'https://a.example' }], [{ url: 'https://a.example', title: 'A' }])).toEqual([
      { url: 'https://a.example', title: 'A' },
    ]);
  });
});

describe('what the interface can show', () => {
  it('names agent, title, role, message and status in every subtask event', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'antigravity';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const started = t.events(run.id, 'team.subtask.started');
    const done = t.events(run.id, 'team.subtask.done');
    expect(started).toHaveLength(4);
    expect(done).toHaveLength(4);
    for (const { payload } of [...started, ...done]) {
      expect(payload).toMatchObject({
        agent: expect.any(String),
        title: expect.any(String),
        role: expect.any(String),
        messageId: expect.any(String),
        workItemId: expect.any(String),
      });
      expect(t.server.repo.getMessage(String(payload.messageId))?.agentId).toBe(payload.agent);
    }
    expect(started.every((e) => e.payload.status === 'running')).toBe(true);
    expect(done.map((e) => e.payload.status).sort()).toEqual(['completed', 'completed', 'completed', 'failed']);
    const [moved] = t.events(run.id, 'team.subtask.reassigned');
    expect(moved!.payload).toMatchObject({ title: 'Food', role: 'Role s2', status: 'reassigned', from: 'antigravity' });
  });

  it('stores plans and reviews in readable form and never streams their raw data', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase, agent }) =>
      phase === 'review' && agent === 'grok'
        ? review({ gaps: ['s2 forgets allergies'], confidence: 0.4 }, 'Mostly fine.')
        : undefined;
    const thread = t.thread();
    const run = await t.start(thread.id, 'collaborate');
    const shown: Record<string, string> = {};
    const off = t.server.eventBus.subscribe(thread.id, 0, ({ type, payload }) => {
      if (type === 'message.delta') shown[String(payload.messageId)] = (shown[String(payload.messageId)] ?? '') + String(payload.delta ?? '');
    });
    await t.finish(run.id);
    off();
    const [plan] = t.messages(run.id, 'team_plan');
    expect(JSON.parse(plan!.parsedVerdictJson!)).toMatchObject({ goal: teamPlan().goal });
    const grok = t.messages(run.id, 'team_review').find((m) => m.agentId === 'grok')!;
    expect(JSON.parse(grok.parsedVerdictJson!)).toMatchObject({ gaps: ['s2 forgets allergies'], confidence: 0.4 });
    expect(grok.content).toBe('Mostly fine.');
    expect(Object.keys(shown).length).toBeGreaterThan(5);
    for (const text of Object.values(shown)) expect(text).not.toMatch(/ai-collab-|"gaps"|"subtasks"|"consensus"/);
    expect(shown[plan!.id]?.trim()).toBe('PLAN_PROSE');
    expect(shown[grok.id]?.trim()).toBe('Mostly fine.');
  });

  it.each([1, 2, 5, 13, 1000])('holds back only the raw data, in pieces of %i', (size) => {
    const shown = (text: string) => {
      const filter = new TrailerFilter();
      let out = '';
      for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
      return out;
    };
    const code = 'Use this:\n```ts\nconst a = 1;\n```\nDone.\n';
    expect(shown(code)).toBe(code);
    expect(shown(`${code}\n\`\`\`ai-collab-review\n{"gaps":[]}\n\`\`\``).trim()).toBe(code.trim());
    expect(shown(`${code}\n~~~json ai-collab-review\n{"gaps":[]}`).trim()).toBe(code.trim());
  });
});
