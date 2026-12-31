import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TurnAccess } from '../src/shared/access.js';
import { ERROR_CODES, getActionHint } from '../src/shared/errors.js';
import type { FolderState } from '../src/server/access.js';
import { AccessWatch, FolderLooks, MAX_MISSES } from '../src/server/orchestrator/access-watch.js';
import { describeFailure, failureDetail } from '../src/web/lib/format.js';
import { describeMissing } from '../src/web/lib/missing.js';
import { bootChanges, change, type Changes } from './changes-engine.js';
import { script as command } from './changes-harness.js';
import { bootEngine, closeAll, fenced, teamPlan } from './engine-harness.js';

const FOLDER = '/work/shop';
const READS: TurnAccess = { web: true, projectDir: FOLDER, changes: false };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('what a running turn uses', () => {
  const watches: AccessWatch[] = [];
  /** A turn whose folder is in the state that the test says. Checks come by hand. */
  function turn(looks: FolderLooks, access: TurnAccess = READS) {
    const controller = new AbortController();
    const now = { access: { ...READS } as TurnAccess | undefined, folder: FOLDER as string | null, waits: false };
    const watch = new AccessWatch({ settings: () => now, isWaiting: () => now.waits, looks, turn: controller });
    watches.push(watch);
    watch.use(access);
    const check = async (times = 1) => {
      for (let i = 0; i < times; i += 1) {
        watch.check();
        await settle();
      }
    };
    return { controller, now, watch, check };
  }
  const always = (state: FolderState) => new FolderLooks(async () => state);

  afterEach(() => watches.splice(0).forEach((watch) => watch.stop()));

  it.each([
    ['web search', { web: false }, READS],
    ['the folder', { projectDir: null }, READS],
    ['the file texts', { text: undefined }, { web: false, projectDir: null, changes: true, text: true }],
  ])('ends when %s is taken away by a setting', async (_name, left, access) => {
    const { check, now, watch, controller } = turn(always('open'), access);
    now.access = { ...access };
    await check(3);
    expect(controller.signal.aborted).toBe(false);
    now.access = { ...access, ...left };
    watch.check();
    expect(controller.signal.aborted).toBe(true);
    expect(watch.taken).toBe('switched_off');
  });

  it('ends when the workspace is taken away, and says that it was that', () => {
    const access: TurnAccess = { web: false, projectDir: null, changes: false, machine: true };
    const { now, watch, controller } = turn(always('open'), access);
    now.folder = null;
    now.access = { ...access };
    watch.check();
    expect(controller.signal.aborted).toBe(false);
    now.access = undefined;
    watch.check();
    expect([controller.signal.aborted, watch.taken]).toEqual([true, 'machine_away']);
  });

  it('ends at once when the folder is another place now, also when only a copy is read', async () => {
    for (const projectDir of [FOLDER, '/copies/run-1/shop']) {
      const { check, watch } = turn(always('closed'), { ...READS, projectDir });
      await check();
      expect(watch.taken).toBe('switched_off');
    }
  });

  it('goes on while the folder is out of reach for a moment, and ends when it stays away', async () => {
    let state: FolderState = 'away';
    const { check, watch } = turn(new FolderLooks(async () => state));
    await check(MAX_MISSES - 1);
    state = 'open';
    await check();
    state = 'away';
    await check(MAX_MISSES - 1);
    expect(watch.taken).toBeNull();
    await check();
    expect(watch.taken).toBe('folder_away');
  });

  it('does not need the folder where a copy or texts are used', async () => {
    const looks = always('away');
    for (const access of [
      { ...READS, projectDir: '/copies/run-1/shop' },
      { web: false, projectDir: null, changes: true, text: true },
    ]) {
      const { check, now, watch } = turn(looks, access);
      now.access = access;
      await check(MAX_MISSES + 2);
      expect(watch.taken).toBeNull();
    }
  });

  it('leaves alone what uses nothing, waits for its place or was stopped', async () => {
    const nothing = turn(always('closed'));
    nothing.watch.use(undefined);
    nothing.now.access = undefined;
    await nothing.check(2);
    expect(nothing.watch.taken).toBeNull();
    const web = turn(always('closed'), { ...READS, projectDir: null });
    await web.check(2);
    expect(web.watch.taken).toBeNull();
    const waits = turn(always('closed'));
    Object.assign(waits.now, { waits: true, access: undefined });
    await waits.check(2);
    expect(waits.watch.taken).toBeNull();
    const stopped = turn(always('closed'));
    stopped.now.access = undefined;
    stopped.controller.abort();
    await stopped.check(2);
    expect(stopped.watch.taken).toBeNull();
  });

  it('takes no notice of a look that comes back late', async () => {
    let answer: (state: FolderState) => void = () => {};
    const slow = () => new FolderLooks(() => new Promise((resolve) => (answer = resolve)));
    const after: Array<(t: ReturnType<typeof turn>) => void> = [
      (t) => t.watch.stop(),
      (t) => t.watch.use(undefined),
      (t) => t.watch.use({ ...READS }),
      (t) => t.controller.abort(),
    ];
    for (const next of after) {
      const t = turn(slow());
      await t.check(3);
      next(t);
      answer('closed');
      await settle();
      expect(t.watch.taken).toBeNull();
    }
  });

  it('asks a disk that does not answer only once, whoever wants to know', async () => {
    const asked: string[] = [];
    const looks = new FolderLooks((folder) => {
      asked.push(folder);
      return new Promise(() => {});
    });
    const two = [turn(looks), turn(looks)];
    for (const t of two) await t.check(MAX_MISSES + 2);
    expect(asked).toEqual([FOLDER]);
    expect(two.map((t) => t.watch.taken)).toEqual([null, null]);
    // Settings still count.
    two[0]!.now.access = undefined;
    await two[0]!.check();
    expect(two[0]!.watch.taken).toBe('switched_off');
    // Reading other files needs the threads that are left.
    void looks.at('/work/second');
    expect(looks.at('/work/third')).toBeNull();
    expect(asked).toEqual([FOLDER, '/work/second']);
  });
});

describe('the words', () => {
  it('are true for a setting and for a folder that is gone', () => {
    const headline = 'Claude was stopped, because something it was using was switched off or is not there any more.';
    expect(describeFailure(ERROR_CODES.ACCESS_LOWERED, 'Claude')).toBe(headline);
    expect(getActionHint(ERROR_CODES.ACCESS_LOWERED, 'claude')).toBe('Tap Retry to ask again. Claude then uses only what is still there.');
    const card = { agentId: 'claude', errorCode: ERROR_CODES.ACCESS_LOWERED } as const;
    expect(failureDetail({ ...card, errorDetail: headline })).toBeNull();
    const away = 'The project folder cannot be found right now.';
    expect(failureDetail({ ...card, errorDetail: away })).toBe(away);
  });
});

describe('in the running app', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    return closeAll();
  });

  const ONE = { selectedAgents: ['claude' as const] };
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** An answer that is being written until the test lets it end. */
  async function writing(t: Changes | Awaited<ReturnType<typeof bootEngine>>, threadId: string) {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    t.h.before = () => held;
    const run = await t.start(threadId, 'parallel', ONE);
    const call = await t.waitFor(() => t.of('direct')[0], 'the call');
    return { run, call, finish };
  }

  it.each([
    ['its copy', async () => { const t = await bootChanges(); return { t, id: t.conversation().id }; }],
    ['the folder itself', async () => { const t = await bootEngine(); return { t, id: t.openThread().id }; }],
  ])('an agent that reads %s goes on when the folder is renamed and renamed back', async (_name, boot) => {
    const { t, id } = await boot();
    const { run, call, finish } = await writing(t, id);
    fs.renameSync(t.projectDir, `${t.projectDir}-away`);
    await wait(2300);
    fs.renameSync(`${t.projectDir}-away`, t.projectDir);
    await wait(1200);
    expect(call.req.signal.aborted).toBe(false);
    finish();
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.messages(run.id, 'reply')[0]!.content).toBe('DIRECT_claude');
  });

  it('the changes of an agent wait for the owner when its folder is out of reach as it ends', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => `Done.\n${change(call, 'src/cart.js', '// CART_TEXT', '// NEW_CART')}`;
    const { run, finish } = await writing(t, thread.id);
    fs.renameSync(t.projectDir, `${t.projectDir}-away`);
    finish();
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.notices(run.id)).toEqual([]);
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('// NEW_CART');
  });

  it('nothing is kept when another place stands where the folder was as an agent ends', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => `Done.\n${change(call, 'src/cart.js', '// CART_TEXT', '// NEW_CART')}`;
    const { run, finish } = await writing(t, thread.id);
    fs.renameSync(t.projectDir, `${t.projectDir}-away`);
    fs.symlinkSync(`${t.projectDir}-away`, t.projectDir);
    finish();
    await t.finish(run.id);
    expect(t.service.textOf(thread.id, 'src/cart.js')).toBeUndefined();
  });

  it('a team that goes on without a folder that is gone says so above its answer', async () => {
    const t = await bootEngine();
    const thread = t.openThread({ webAccess: false });
    const [first, ...others] = teamPlan().subtasks;
    t.h.script = ({ phase }) =>
      phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks: [first!, ...others.map((part) => ({ ...part, dependsOn: [] }))] })) : undefined;
    for (const id of ['grok', 'antigravity'] as const) t.server.repo.setAccessLimit(id, { web: false, files: false, changes: false });
    t.h.before = ({ phase, req }) => {
      if (phase !== 'subtask' || !req.access?.projectDir) return;
      fs.renameSync(t.projectDir, `${t.projectDir}-away`);
      return new Promise(() => {});
    };
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(run).toMatchObject({ status: 'completed_degraded', artifactMd: 'MERGED ANSWER' });
    expect(describeMissing(run, t.messages(run.id), t.server.repo.listWorkItemsByRun(run.id))).toBe(
      `The project folder could not be found, so “${first!.title}” came about without it.`,
    );
  }, 20_000);

  it('the only agent of a team that goes on without a folder that is gone says so above its answer', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) =>
      phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', teamPlan({ execution: 'solo', soloAgent: 'grok', subtasks: [] })) : undefined;
    t.h.before = ({ phase, req }) => {
      if (phase !== 'direct' || !req.access?.projectDir) return;
      fs.renameSync(t.projectDir, `${t.projectDir}-away`);
      return new Promise(() => {});
    };
    const run = await t.finish((await t.start(t.openThread({ webAccess: false }).id, 'collaborate')).id);
    expect(run).toMatchObject({ status: 'completed_degraded', artifactMd: 'DIRECT_grok' });
    expect(describeMissing(run, t.messages(run.id))).toBe(
      'The project folder could not be found, so the answer came about without it.',
    );
  }, 20_000);

  it('a part that was written again once the folder was back does not count as written without it', async () => {
    const t = await bootEngine();
    const thread = t.openThread({ webAccess: false });
    const parts = teamPlan().subtasks.map((part) => ({ ...part, dependsOn: [] }));
    t.h.script = ({ phase }) => (phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks: parts })) : undefined);
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'claude';
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    t.h.fail = () => false;
    t.h.before = ({ phase }) => {
      if (phase !== 'subtask') return;
      fs.renameSync(t.projectDir, `${t.projectDir}-away`);
      return new Promise(() => {});
    };
    const failed = () => t.messages(run.id, 'subtask').filter((m) => m.status === 'error').at(-1)!;
    const { body } = await t.api<{ message: { id: string } }>(`/api/messages/${failed().id}/retry`, 'POST', {});
    await wait((MAX_MISSES + 1) * 1000);
    await t.waitFor(() => failed().id === body.message.id && t.server.repo.getRun(run.id)!.status !== 'running', 'the end');
    t.h.before = () => {};
    fs.renameSync(`${t.projectDir}-away`, t.projectDir);
    expect((await t.retry(failed().id)).message!.status).toBe('completed');
    expect(t.of('subtask', 'claude').at(-1)!.req.access?.projectDir).toBe(t.projectDir);
    const now = t.server.repo.getRun(run.id)!;
    expect(describeMissing(now, t.messages(run.id), t.server.repo.listWorkItemsByRun(run.id))).toBeNull();
  }, 30_000);

  it('an agent is ended when a link stands where its folder was', async () => {
    const t = await bootEngine();
    const { run, call } = await writing(t, t.openThread().id);
    const other = path.join(t.root, 'other');
    fs.renameSync(t.projectDir, other);
    fs.symlinkSync(other, t.projectDir);
    expect((await t.finish(run.id)).status).toBe('failed');
    expect(call.req.signal.aborted).toBe(true);
    expect(t.messages(run.id, 'reply')[0]).toMatchObject({ status: 'error', errorCode: 'ACCESS_LOWERED' });
  });

  it('a disk that does not answer holds nobody up', async () => {
    const t = await bootEngine();
    const { run, finish } = await writing(t, t.openThread().id);
    const waits = vi.spyOn(fs, 'lstatSync');
    const looks: unknown[] = [];
    const look = fs.promises.lstat;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: string) => {
      if (target !== t.projectDir) return look(target);
      looks.push(target);
      return new Promise(() => {});
    }) as unknown as typeof look);
    await wait(3300);
    expect(looks).toHaveLength(1);
    expect(waits.mock.calls.filter(([target]) => target === t.projectDir)).toEqual([]);
    expect((await t.api('/api/health')).status).toBe(200);
    finish();
    expect((await t.finish(run.id)).status).toBe('completed');
  });

  it.each([
    ['the folder is removed on the Mac', (t: Changes) => command(t.root, ['remove', 'Corner shop'])],
    ['the folder is closed for changes on the Mac', (t: Changes) => command(t.root, ['changes', 'Corner shop', 'off'])],
    ['project files are switched off', (t: Changes) => t.api('/api/access/claude', 'PUT', { files: false })],
  ] as const)('an agent that was sent the file texts is ended when %s', async (_name, take) => {
    const t = await bootChanges();
    t.withoutTools('claude');
    const { run, call } = await writing(t, t.conversation().id);
    expect(call.req.access).toMatchObject({ projectDir: null, text: true });
    await take(t);
    await t.finish(run.id);
    expect(call.req.signal.aborted).toBe(true);
    expect(t.messages(run.id, 'reply')[0]).toMatchObject({ status: 'error', errorCode: 'ACCESS_LOWERED' });
  });

  it('an answer that moved to the paid API goes on, because it uses nothing', async () => {
    const t = await bootEngine({ env: { AUTO_API_FALLBACK: 'true' } });
    const thread = t.openThread();
    const registry = t.server.adapters as unknown as Record<'primaryAdapters' | 'apiFallbackAdapters', Record<string, object>>;
    const plan = registry.primaryAdapters.claude!;
    Object.defineProperty(plan, 'transport', { value: 'cli-oneshot' });
    Object.assign(plan, {
      async *streamTurn() {
        yield { type: 'error', code: 'CLI_SUBSCRIPTION_CAP', message: 'Used up', retryable: false };
      },
    });
    let begun = false;
    registry.apiFallbackAdapters.claude = {
      id: 'claude',
      transport: 'api',
      capabilities: t.server.adapters.getCapabilities('claude'),
      async *streamTurn({ signal }: { signal: AbortSignal }) {
        yield { type: 'init', transport: 'api', model: 'paid' };
        begun = true;
        await wait(2300);
        yield signal.aborted
          ? { type: 'error', code: 'RUN_ABORTED', message: 'Stopped', retryable: false }
          : { type: 'done', fullText: 'PAID_ANSWER' };
      },
    };
    const run = await t.start(thread.id, 'parallel', ONE);
    await t.waitFor(() => begun, 'the paid API');
    t.server.repo.setAccessLimit('claude', { web: false, files: false, changes: false });
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.messages(run.id, 'reply')[0]!.content).toBe('PAID_ANSWER');
  });
});
