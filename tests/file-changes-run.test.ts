import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { AdapterEvent, AdapterTurnRequest } from '../src/shared/types.js';
import { gotPlace, workStart } from '../src/shared/workload.js';
import { ask, bootChanges, change, markOf, newFile, SHOP } from './changes-engine.js';
import { AGENTS, closeAll, fenced, teamPlan } from './engine-harness.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
});

const ONE = { selectedAgents: ['claude' as const] };
const cartChange = (call: Parameters<typeof change>[0], text = 'export const cart = [1];') =>
  change(call, 'src/cart.js', 'export const cart = [];', text);

/** Holds something until it is let go. */
function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { passed, open };
}

describe('one agent', () => {
  it('reads a copy, and its blocks become changes that wait', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => `I made the cart longer.\n\n${cartChange(call)}`;
    const run = await t.start(thread.id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');

    const [call, ...more] = t.of('direct');
    expect(more).toHaveLength(0);
    expect(call!.req.access!.projectDir).toContain(t.copiesDir);
    expect(call!.system).toContain('You cannot write to them: you suggest changes in your answer');
    expect(call!.system).not.toContain('but you cannot change them');
    const [message] = t.answers(run.id);
    expect(message!.content).toBe('I made the cart longer.');
    expect(message!.activity[0]).toEqual({ kind: 'change_file', detail: 'src/cart.js', outcome: 'used' });
    expect(t.service.textOf(thread.id, 'src/cart.js')).toBe('export const cart = [1];\n// CART_TEXT\n');
    expect(fs.readFileSync(path.join(t.projectDir, 'src/cart.js'), 'utf8')).toBe(SHOP['src/cart.js']);
    expect(t.service.log).toEqual(['open', 'commit claude', 'close']);
  });

  it('shows no line of a block while the answer streams, also not while it thinks', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.tools = (call) => [{ type: 'thinking_delta', text: `Trying it out.\n${cartChange(call, 'THOUGHT_TEXT')}\n` }];
    t.h.script = (call) => `Before.\n\n${cartChange(call, 'STREAMED_TEXT')}`;
    const run = await t.start(thread.id, 'parallel', ONE);
    await t.finish(run.id);
    const streamed = [...t.events(run.id, 'message.delta'), ...t.events(run.id, 'message.thinking')];
    expect(streamed.length).toBeGreaterThan(1);
    // Put together, because a piece could end in the middle of a word.
    const seen = `${streamed.map((event) => event.payload.delta).join('')}${t.shown(thread.id)}`;
    expect(seen).toContain('Trying it out.');
    expect(seen).not.toMatch(/@@|STREAMED_TEXT|THOUGHT_TEXT|ABOUT_TEXT/);
  });

  it('has words for an answer of nothing but blocks', async () => {
    const t = await bootChanges();
    t.h.script = (call) => `${cartChange(call)}\n${newFile(call, 'src/__init__.py', 'x = 1')}`;
    const run = await t.start(t.conversation().id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.answers(run.id)[0]!.content).toBe('Changed src/cart.js and `src/__init__.py`.');
  });

  it('tells the next question what waits already', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => (t.calls.length === 1 ? `First.\n\n${cartChange(call)}` : 'Second.');
    await t.finish((await t.start(thread.id, 'parallel', ONE)).id);
    await t.finish((await t.start(thread.id, 'parallel', ONE)).id);
    const [, second] = t.of('direct');
    expect(second!.prompt).toContain('differences in src/cart.js, changed by Claude');
    expect(second!.prompt).toContain('export const cart = [1];');
    expect(second!.prompt.indexOf('differences in')).toBeLessThan(second!.prompt.indexOf('USER_PROMPT'));
  });

  it('gets the files as text when it cannot open them, and may ask for more once', async () => {
    const t = await bootChanges();
    t.withoutTools('codex');
    const thread = t.conversation();
    t.h.script = (call) =>
      t.calls.length === 1 ? ask(call, 'src/total.js') : `Done.\n\n${cartChange(call)}\n${ask(call, 'README.md')}`;
    const run = await t.start(thread.id, 'parallel', { selectedAgents: ['codex'] });
    expect((await t.finish(run.id)).status).toBe('completed');
    const calls = t.of('direct');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.req.access).toMatchObject({ projectDir: null, text: true, changes: true });
    expect(calls[0]!.system).toContain('the app sends you texts from it');
    expect(calls[0]!.prompt).toContain('CART_TEXT');
    // It cannot look anything up, so the first texts come again.
    expect(calls[1]!.prompt).toContain('CART_TEXT');
    expect(calls[1]!.prompt).toContain('You asked for files');
    expect(calls[1]!.req.planOnly).toBe(true);
    expect(t.answers(run.id)[0]!.content).toBe('Done.');
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[1]');
    expect(t.shown(thread.id)).not.toMatch(/CART_TEXT|TOTAL_TEXT|README_TEXT/);
  });

  it('fails when it only asks for files and then says nothing', async () => {
    const t = await bootChanges();
    t.withoutTools('codex');
    t.h.script = (call) => ask(call, 'src/total.js');
    const run = await t.start(t.conversation().id, 'parallel', { selectedAgents: ['codex'] });
    expect((await t.finish(run.id)).status).toBe('failed');
    expect(t.answers(run.id)[0]).toMatchObject({ status: 'error', errorCode: 'MODEL_NO_ANSWER' });
    expect(t.of('direct')).toHaveLength(2);
  });
});

it('hands over to an agent that may change files as well when Auto chose one at its limit', async () => {
  const t = await bootChanges();
  t.limit('codex', { changes: false });
  const thread = t.conversation();
  const claude = t.server.adapters.getAdapter('claude') as MockProviderAdapter;
  claude.setFaultOptions({ failWithCode: 'CLI_SUBSCRIPTION_CAP', resetsAtMs: Date.now() + 3_600_000 });
  t.h.script = (call) => `Done.\n\n${cartChange(call)}`;
  const run = await t.start(thread.id, 'parallel', {
    mode: undefined,
    selectedAgents: undefined,
    routing: 'auto',
    content: 'Fix this TypeScript function',
  });
  const ended = await t.finish(run.id);
  expect(ended.status).toBe('completed');
  const [agent] = ended.selectedAgents;
  expect(['antigravity', 'grok']).toContain(agent);
  expect(t.service.waiting(thread.id).get('src/cart.js')!.by.map((by) => by.agent)).toEqual([agent]);
  expect(t.service.log).toEqual(['open', `commit ${agent}`, 'close']);
});

describe('a second round', () => {
  const wrong = (call: Parameters<typeof change>[0]) => change(call, 'src/total.js', 'NOT_THERE', 'x');
  const right = (call: Parameters<typeof change>[0]) =>
    change(call, 'src/total.js', 'export const total = 0;', 'export const total = 1;');

  it('repairs blocks that did not fit and adds up what both rounds used', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => (t.calls.length === 1 ? `Good answer.\n\n${cartChange(call)}\n${wrong(call)}` : right(call));
    const run = await t.start(thread.id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');
    const [first, second] = t.of('direct');
    expect(markOf(second!)).toBe(markOf(first!));
    expect(second!.prompt).toContain('files that did not fit');
    const [message] = t.answers(run.id);
    expect(message!.content).toBe('Good answer.');
    expect(message!.activity.filter((a) => a.kind === 'change_file')).toHaveLength(2);
    const tokens = (call: typeof first) => Math.ceil((call!.system.length + call!.prompt.length) / 4);
    expect(message!.inputTokens).toBe(tokens(first) + tokens(second));
    expect(t.service.textOf(thread.id, 'src/total.js')).toContain('total = 1');
  });

  it('comes only once, and says what still did not fit', async () => {
    const t = await bootChanges();
    t.h.script = (call) => (t.calls.length === 1 ? `Good answer.\n\n${wrong(call)}` : wrong(call));
    const run = await t.start(t.conversation().id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.of('direct')).toHaveLength(2);
    expect(t.answers(run.id)[0]!.content).toBe('Good answer.');
    expect(t.answers(run.id)[0]!.activity[0]).toEqual({ kind: 'change_file', detail: 'src/total.js', outcome: 'failed' });

    // The answer says what it wanted to change, so the next question says that the file does not have it.
    t.h.script = () => 'Next.';
    const next = await t.start(run.threadId, 'parallel', { selectedAgents: ['grok'] });
    await t.finish(next.id);
    expect(t.of('direct', 'grok')[0]!.prompt).toMatch(/claude: Good answer\.\n\nThe changes .* did not fit.*: src\/total\.js\n/);
  });

  it('that failed is known to the next question also when a team left the work to one agent', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => {
      if (call.phase === 'plan') return fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks: [], execution: 'solo', soloAgent: 'claude' }));
      return t.of('direct').length === 1 ? `Good answer.\n\n${wrong(call)}` : wrong(call);
    };
    const run = await t.start(thread.id, 'collaborate');
    expect((await t.finish(run.id)).status).toMatch(/^completed/);

    t.h.script = () => 'Next.';
    await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['grok'] })).id);
    const [next] = t.of('direct', 'grok');
    expect(next!.prompt).toMatch(/: Good answer\.\n\nThe changes .* did not fit.*: src\/total\.js\n/);
    expect(next!.prompt.split('Good answer.')).toHaveLength(2);
  });

  for (const how of ['an error', 'an exception', 'a refusal by a hook'] as const) {
    it(`never spoils the answer that is there: ${how}`, async () => {
      const t = await bootChanges();
      const thread = t.conversation();
      t.h.script = (call) => `Good answer.\n\n${cartChange(call)}\n${wrong(call)}`;
      const second = () => t.calls.length >= 2;
      if (how === 'an error') t.h.fail = second;
      if (how === 'an exception') {
        t.h.before = () => {
          if (second()) throw new Error('SECRET_DETAIL');
        };
      }
      if (how === 'a refusal by a hook') {
        t.server.hooks.onBeforeAdapterCall('test', ({ request }) =>
          request.planOnly ? { action: 'veto', code: 'VALIDATION_ERROR', message: 'No.' } : { action: 'allow' },
        );
      }
      const run = await t.start(thread.id, 'parallel', ONE);
      expect(await t.finish(run.id)).toMatchObject({ status: 'completed', errorCode: null });
      expect(t.answers(run.id)[0]).toMatchObject({ status: 'completed', content: 'Good answer.', errorCode: null });
      expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[1]');
      expect(t.notices(run.id).join()).toMatch(/could not finish a second try/);
      expect(t.shown(thread.id)).not.toContain('SECRET_DETAIL');
    });
  }

  it('does not start when the owner lowered the limit meanwhile, and nothing is kept', async () => {
    for (const close of ['limit', 'files', 'folder', 'remove'] as const) {
      const t = await bootChanges();
      const thread = t.conversation();
      t.h.script = (call) => `Good answer.\n\n${cartChange(call)}\n${wrong(call)}`;
      t.h.during = () => {
        if (close === 'limit') t.limit('claude', { changes: false });
        if (close === 'files') t.limit('claude', { files: false });
        if (close === 'folder') t.server.repo.setProjectChanges(t.project.id, false);
        if (close === 'remove') t.server.repo.deleteProject(t.project.id);
      };
      const run = await t.start(thread.id, 'parallel', ONE);
      expect((await t.finish(run.id)).status, close).toBe('completed');
      expect(t.of('direct'), close).toHaveLength(1);
      expect(t.answers(run.id)[0]!.content, close).toBe('Good answer.');
      expect(t.service.waiting(thread.id).size, close).toBe(0);
      expect(t.notices(run.id), close).toEqual(['Claude may not change files any more, so its changes were not kept.']);
      expect(t.service.openCopies, close).toBe(0);

      // The next agent does not take for granted that the files were changed.
      expect(t.answers(run.id)[0]!.activity, close).toContainEqual({ kind: 'change_file', outcome: 'refused' });
      t.h.script = () => 'Next.';
      t.h.during = undefined;
      await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['grok'] })).id);
      expect(t.of('direct', 'grok')[0]!.prompt, close).toMatch(/claude: Good answer\.\n\nNone of the file changes .* were kept/);
    }
  });

  it('may wait for a free place, which does not count as work', async () => {
    const WAIT_MS = 400;
    const t = await bootChanges({ env: { MAX_CONCURRENT_PER_PROVIDER: '1' } });
    const [mine, other] = [t.conversation(), t.conversation({ changeFiles: false })];
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    t.h.script = (call) => {
      if (call.req.threadId !== mine.id) return 'Other.';
      return call.prompt.includes('your answer so far') ? right(call) : `Good answer.\n\n${wrong(call)}`;
    };
    const started = gate();
    const asked = gate();
    t.h.before = (call) => {
      if (call.req.threadId === other.id) return pause(WAIT_MS);
      return started.open(), asked.passed;
    };
    const run = await t.start(mine.id, 'parallel', ONE);
    await started.passed;
    const next = await t.start(other.id, 'parallel', ONE);
    await t.waitFor(() => t.answers(next.id)[0]?.queuedAt, 'the other question to wait');
    await pause(50);
    asked.open();
    await t.waitFor(() => t.calls.length === 2, 'the other question to get the place');
    // It worked already, so it does not count as one that never began.
    expect(gotPlace(t.answers(run.id)[0]!)).toBe(true);
    expect((await t.finish(run.id)).status).toBe('completed');

    expect(t.of('direct').map((call) => call.req.threadId)).toEqual([mine.id, other.id, mine.id]);
    const [message] = t.answers(run.id);
    expect(workStart(message!)).toBe(message!.createdAt);
    expect(message!.latencyMs).toBeGreaterThanOrEqual(50);
    expect(message!.latencyMs).toBeLessThan(t.server.repo.getRun(run.id)!.finishedAt! - message!.createdAt - WAIT_MS / 2);
  });

  it('is left out when there is hardly any time left', async () => {
    const t = await bootChanges();
    t.server.config.wallTimeoutMs = 5_000;
    t.h.script = (call) => `Good answer.\n\n${wrong(call)}`;
    const run = await t.start(t.conversation().id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.of('direct')).toHaveLength(1);
  });
});

describe('the paid API', () => {
  /** Stands in for the registry, which decides who answers. */
  function answerWith(t: Awaited<ReturnType<typeof bootChanges>>, reply: (req: AdapterTurnRequest) => AdapterEvent[]) {
    const requests: Array<{ request: AdapterTurnRequest; forceApiFallback?: boolean }> = [];
    vi.spyOn(t.server.adapters, 'streamTurn').mockImplementation(async function* (opts) {
      requests.push(opts);
      yield* reply(opts.request);
    });
    return requests;
  }
  const done = (transport: 'api' | 'cli-oneshot', text: string): AdapterEvent[] => [
    { type: 'init', provider: 'claude', transport, model: 'm' },
    { type: 'text_delta', text },
    { type: 'done', fullText: text, thinking: '', durationMs: 1 },
  ];

  it('gets nothing from the folder when the user chose it for a retry', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => `First.\n\n${cartChange(call)}`;
    const run = await t.start(thread.id, 'parallel', ONE);
    await t.finish(run.id);
    vi.spyOn(t.server.adapters, 'hasApiFallback').mockReturnValue(true);
    const requests = answerWith(t, () => done('api', 'From the API.'));
    const opens = t.service.log.length;
    await t.server.engine.retryMessage(t.answers(run.id)[0]!.id, { forceApiFallback: true });
    await t.server.engine.waitForIdle();
    expect(requests).toHaveLength(1);
    const { access, projectText, changeRules, systemPrompt, prompt } = requests[0]!.request;
    expect([access, projectText, changeRules]).toEqual([undefined, undefined, undefined]);
    expect(`${systemPrompt}${prompt}`).not.toMatch(/_TEXT|@@|cart = \[1\]|copies/);
    expect(t.service.log).toHaveLength(opens);
  });

  it('is never asked twice, and its answer changes no files', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const requests = answerWith(t, (req) => {
      const mark = /@@\w{6}/.exec(req.changeRules!)![0];
      return done('api', `Answer.\n\n${mark} CHANGE src/cart.js\nNOT_THERE\n${mark} TO\nx\n${mark} END`);
    });
    const run = await t.start(thread.id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(requests).toHaveLength(1);
    expect(t.service.waiting(thread.id).size).toBe(0);
  });

  it('gets the texts of the folder only in the field that the paid API never sees', async () => {
    const t = await bootChanges();
    t.withoutTools('claude');
    const requests = answerWith(t, (req) => {
      const mark = /@@\w{6}/.exec(req.changeRules!)![0];
      return done('cli-oneshot', requests.length === 1 ? `${mark} OPEN src/total.js` : 'Done.');
    });
    const run = await t.start(t.conversation().id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(requests.map(({ request }) => Boolean(request.planOnly))).toEqual([false, true]);
    for (const { request } of requests) {
      expect(request.projectText).toContain('CART_TEXT');
      expect(`${request.systemPrompt}${request.prompt}`).not.toMatch(/CART_TEXT|TOTAL_TEXT|README_TEXT|@@/);
    }
  });

  it('keeps the texts for Antigravity within what one argument can hold', async () => {
    const t = await bootChanges();
    t.withoutTools('antigravity');
    for (let i = 0; i < 10; i += 1) fs.writeFileSync(path.join(t.projectDir, `long${i}.txt`), `é${'ü'.repeat(6000)}\n`);
    vi.spyOn(t.server.adapters, 'getConfiguredTransport').mockReturnValue('cli-oneshot');
    const requests = answerWith(t, () => done('cli-oneshot', 'Done.'));
    const content = `USER_PROMPT ${'x'.repeat(70_000)}`;
    const run = await t.start(t.conversation().id, 'parallel', { selectedAgents: ['antigravity'], content });
    expect((await t.finish(run.id)).status).toBe('completed');
    const { prompt, projectText = '', changeRules = '' } = requests[0]!.request;
    expect(projectText.length).toBeGreaterThan(1000);
    expect(Buffer.byteLength(prompt + projectText + changeRules)).toBeLessThanOrEqual((process.platform === 'linux' ? 116 : 768) * 1024);
  });
});

describe('who only reads', () => {
  for (const mode of ['parallel', 'council', 'relay'] as const) {
    it(`everybody in ${mode} with several agents`, async () => {
      const t = await bootChanges();
      const thread = t.conversation();
      const run = await t.start(thread.id, mode, { selectedAgents: AGENTS });
      expect((await t.finish(run.id)).status).toBe('completed');
      expect(t.calls.length).toBeGreaterThanOrEqual(3);
      for (const call of t.calls) {
        expect(call.system).not.toMatch(/@@/);
        expect(call.system).toContain('but you cannot change them');
        expect(call.req.access!.projectDir).toContain('copies');
      }
      // All of them share one copy.
      expect(t.service.log).toEqual(['open', 'close']);
    });
  }

  it('an agent that is asked later, and one whose limit says so', async () => {
    const t = await bootChanges();
    t.limit('claude', { changes: false });
    const thread = t.conversation();
    const run = await t.start(thread.id, 'parallel', ONE);
    await t.finish(run.id);
    const later = await t.server.engine.addMissingAgent(run.id, 'grok');
    await t.server.engine.waitForIdle();
    expect(t.server.repo.getMessage(later.id)!.status).toBe('completed');
    expect(await t.retry(later.id)).toMatchObject({ status: 202 });
    expect(t.of('direct')).toHaveLength(3);
    for (const call of t.of('direct')) expect(call.system).not.toMatch(/@@/);
    expect(t.service.log).toEqual(['open', 'close', 'open', 'close', 'open', 'close']);
  });

  it('nobody when there is no copy, and the owner is told why once', async () => {
    for (const problem of ['too_many_files', 'no_space', 'stuck', 'failed'] as const) {
      const t = await bootChanges();
      t.service.problem = problem;
      const run = await t.start(t.conversation().id, 'parallel', { selectedAgents: AGENTS });
      expect((await t.finish(run.id)).status).toBe('completed');
      for (const call of t.calls) {
        expect(call.req.access!.projectDir).toBe(t.projectDir);
        expect(call.system).not.toMatch(/@@/);
      }
      expect(t.notices(run.id)).toHaveLength(1);
      expect(t.notices(run.id)[0]).toMatch(/“Corner shop”/);
    }
  });

  it('an agent that may not read files gets no copy and no word about changes', async () => {
    const t = await bootChanges();
    t.limit('claude', { files: false });
    const run = await t.start(t.conversation().id, 'parallel', ONE);
    await t.finish(run.id);
    expect(t.of('direct')[0]!.system).not.toMatch(/@@|Corner shop/);
    expect(t.service.log).toEqual([]);
  });
});

describe('the copy is gone before the end is announced', () => {
  /** Remembers how many copies there were whenever a page or the owner heard that a run stands still. */
  function watch(t: Awaited<ReturnType<typeof bootChanges>>, threadId: string): Array<[string, number]> {
    const heard: Array<[string, number]> = [];
    t.listen(threadId, (type) => {
      if (['run.completed', 'run.paused', 'team.plan.waiting'].includes(type)) heard.push([type, t.service.openCopies]);
    });
    t.server.hooks.onRunComplete('watch', ({ status }) => void heard.push([String(status), t.service.openCopies]));
    return heard;
  }
  const allClosed = (heard: Array<[string, number]>) => {
    expect(heard.length).toBeGreaterThan(0);
    for (const [what, copies] of heard) expect(copies, what).toBe(0);
  };

  it('when it is finished, when it failed and when it is tried again', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const heard = watch(t, thread.id);
    t.h.fail = () => t.calls.length === 1;
    const run = await t.start(thread.id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('failed');
    allClosed(heard);
    t.h.script = (call) => `Now.\n\n${cartChange(call)}`;
    const { message } = await t.retry(t.answers(run.id)[0]!.id);
    expect(message).toMatchObject({ status: 'completed', content: 'Now.' });
    // The first try changed nothing.
    expect(t.calls.at(-1)!.prompt).not.toContain('from your earlier answer');
    await t.server.engine.waitForIdle();
    expect(t.server.repo.getRun(run.id)!.status).toBe('completed');
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[1]');
    expect(heard.length).toBeGreaterThanOrEqual(3);
    allClosed(heard);
  });

  it('when it is stopped while it writes, while it tries again, and while the copy is made', async () => {
    for (const when of ['first', 'second', 'copy'] as const) {
      const t = await bootChanges();
      const thread = t.conversation();
      const heard = watch(t, thread.id);
      const hold = gate();
      const reached = gate();
      t.h.script = (call) => `Good answer.\n\n${cartChange(call)}\n${change(call, 'src/total.js', 'NOT_THERE', 'x')}`;
      if (when === 'copy') {
        t.service.beforeOpen = () => (reached.open(), hold.passed);
      } else {
        t.h.before = () => {
          if (t.calls.length < (when === 'first' ? 1 : 2)) return;
          reached.open();
          return hold.passed;
        };
      }
      const run = await t.start(thread.id, 'parallel', ONE);
      await reached.passed;
      const stopped = t.server.engine.stopRun(run.id);
      if (when === 'copy') setTimeout(hold.open, 20);
      expect((await stopped).status, when).toBe('aborted');
      expect(t.answers(run.id)[0], when).toMatchObject({
        status: 'aborted',
        content: when === 'second' ? 'Good answer.' : '',
      });
      expect(t.service.waiting(thread.id).size, when).toBe(0);
      allClosed(heard);
      hold.open();
    }
  });

  it('when something in the engine breaks', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const heard = watch(t, thread.id);
    const { repo } = t.server;
    const update = repo.updateRoundStatus.bind(repo);
    vi.spyOn(repo, 'updateRoundStatus').mockImplementation((id, status) => {
      if (status === 'completed') throw new Error('Broken');
      return update(id, status);
    });
    const run = await t.start(thread.id, 'parallel', ONE);
    expect((await t.finish(run.id)).status).toBe('failed');
    allClosed(heard);
  });

  it('when a relay waits for the owner, and makes a new one when it goes on', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const heard = watch(t, thread.id);
    t.h.fail = ({ phase }) => phase === 'relay' && t.of('relay').length === 2;
    const run = await t.start(thread.id, 'relay', { selectedAgents: AGENTS });
    expect((await t.finish(run.id)).status).toBe('paused_on_error');
    allClosed(heard);
    await t.server.engine.resumeRelay(run.id, 'retry');
    expect((await t.finish(run.id)).status).toBe('completed');
    allClosed(heard);
    expect(t.service.log).toEqual(['open', 'close', 'open', 'close']);
  });

  it('when the app is stopped', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const reached = gate();
    t.h.before = () => (reached.open(), new Promise<void>(() => {}));
    await t.start(thread.id, 'parallel', ONE);
    await reached.passed;
    expect(t.service.openCopies).toBe(1);
    await t.close();
    expect(t.service.openCopies).toBe(0);
  });

  it('so the next question can start while the last one still sends its notifications', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const hold = gate();
    let first = true;
    t.server.hooks.onRunComplete('hold', () => {
      if (!first) return;
      first = false;
      return hold.passed;
    });
    t.h.script = (call) =>
      t.calls.length === 1
        ? `One.\n\n${cartChange(call)}`
        : `Two.\n\n${change(call, 'src/cart.js', 'export const cart = [1];', 'export const cart = [2];')}`;
    const one = await t.start(thread.id, 'parallel', ONE);
    await t.waitFor(() => t.server.repo.getRun(one.id)!.status === 'completed', 'the first answer');
    const two = await t.start(thread.id, 'parallel', ONE);
    expect((await t.finish(two.id)).status).toBe('completed');
    hold.open();
    await t.server.engine.waitForIdle();
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[2]');
    expect(t.service.log).toEqual(['open', 'commit claude', 'close', 'open', 'commit claude', 'close']);
  });
});
