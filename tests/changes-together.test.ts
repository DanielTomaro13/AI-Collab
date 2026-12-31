import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChangeSet, FileRef } from '../src/shared/changes.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { bootChanges, change, newFile, type Changes } from './changes-engine.js';
import { readFiles, script as command, writeFiles } from './changes-harness.js';
import { closeAll, fenced, review, teamPlan, type Call } from './engine-harness.js';

/** Answers of agents, the owner's requests and commands on the Mac, all at once, as in the running app. */

afterEach(closeAll);

type Reply = { changeSets: ChangeSet[] } & Partial<ApiErrorEnvelope>;

const ONE = { selectedAgents: ['claude' as const] };
const cart = (call: Call, from = '[]', to = '[1]'): string =>
  change(call, 'src/cart.js', `export const cart = ${from};`, `export const cart = ${to};`);
const total = (call: Call, from = 0, to = 1): string =>
  change(call, 'src/total.js', `export const total = ${from};`, `export const total = ${to};`);
const many = (call: Call, count: number, folder: string): string =>
  Array.from({ length: count }, (_, i) => newFile(call, `${folder}/file-${i}.js`, `export const n${i} = ${i};`)).join('\n');

/** Changes of lines this far apart can be joined. */
const LONG = 'first\n\n\n\nlast\n';

/** Holds something until it is let go. */
function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { passed, open };
}

/** What the page of the owner does. */
function owner(t: Changes, threadId: string) {
  const sets = async (): Promise<ChangeSet[]> => (await t.api<Reply>(`/api/threads/${threadId}/changes`)).body.changeSets;
  const open = async (): Promise<ChangeSet> => (await sets()).find((set) => set.status === 'open')!;
  const look = (set: ChangeSet, name: string, keep = true) =>
    t.api<Partial<ApiErrorEnvelope>>(`/api/changes/${set.id}/file`, 'POST', {
      path: name, digest: set.files.find((file) => file.path === name)!.digest, keep,
    });
  return {
    sets,
    open,
    look,
    /** Taps Good for these files, or for all. */
    good(set: ChangeSet, names = set.files.map((file) => file.path)): FileRef[] {
      const files = set.files.filter((file) => names.includes(file.path)).map(({ path: name, digest }) => ({ path: name, digest }));
      for (const file of files) t.server.changes.look(set.id, { ...file, keep: true });
      return files;
    },
    apply: (set: ChangeSet, files: FileRef[]) => t.api<Reply>(`/api/changes/${set.id}/apply`, 'POST', { files }),
    undo: (set: ChangeSet) => t.api<Reply>(`/api/changes/${set.id}/undo`, 'POST', {}),
  };
}

async function answer(t: Changes, threadId: string, script: (call: Call) => string): Promise<string> {
  t.h.script = script;
  const run = await t.start(threadId, 'parallel', ONE);
  expect((await t.finish(run.id)).status).toBe('completed');
  return run.id;
}

const text = (t: Changes, name: string): string => fs.readFileSync(path.join(t.projectDir, name), 'utf8');
const noCopies = (t: Changes): void => {
  expect(t.service.openCopies).toBe(0);
  const left = fs.existsSync(t.copiesDir) ? (fs.readdirSync(t.copiesDir, { recursive: true }) as string[]) : [];
  expect(left.filter((name) => name.includes(path.sep))).toEqual([]);
};

describe('while an answer is being written', () => {
  it('the owner closes or removes the folder on the Mac, and nothing of it is kept', async () => {
    for (const args of [['changes', 'Corner shop', 'off'], ['remove', 'Corner shop']]) {
      const t = await bootChanges();
      const thread = t.conversation();
      const [reached, hold] = [gate(), gate()];
      t.h.script = (call) => `Good answer.\n\n${cart(call)}\n${change(call, 'src/total.js', 'NOT_THERE', 'x')}`;
      t.h.before = () => (reached.open(), hold.passed);
      const run = await t.start(thread.id, 'parallel', ONE);
      await reached.passed;
      expect(t.service.openCopies).toBe(1);
      expect(await command(t.root, args), args[0]).toMatchObject({ ok: true });
      if (args[0] === 'remove') {
        // It was reading there, so it is stopped although it never comes to an end by itself.
        expect(fs.existsSync(t.of('direct')[0]!.req.access!.projectDir!)).toBe(false);
        await t.finish(run.id);
        expect(t.answers(run.id)[0]).toMatchObject({ status: 'error', errorCode: 'ACCESS_LOWERED' });
      } else {
        // It may go on reading, and only its changes are refused.
        hold.open();
        expect((await t.finish(run.id)).status).toBe('completed');
        expect(t.answers(run.id)[0]!.content).toBe('Good answer.');
        expect(t.notices(run.id)).toEqual(['Claude may not change files any more, so its changes were not kept.']);
      }
      expect(t.of('direct'), args[0]).toHaveLength(1);
      expect(await owner(t, thread.id).sets()).toEqual([]);
      expect(text(t, 'src/cart.js')).toContain('cart = []');
      noCopies(t);
    }
  }, 60_000);

  it('a limit that is lowered under Your AIs stops one agent of a team and not the other', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const plan = teamPlan();
    const [first, second] = plan.subtasks;
    const subtasks = [
      { ...first!, owner: 'claude' as const, dependsOn: [], files: ['src/cart.js'] },
      { ...second!, owner: 'grok' as const, dependsOn: [], files: ['src/total.js'] },
    ];
    const hold = gate();
    t.h.script = (call) => {
      if (call.phase === 'plan') return fenced('PLAN', 'ai-collab-plan', { ...plan, subtasks });
      if (call.phase !== 'subtask') return undefined;
      return `Part done.\n\n${call.agent === 'claude' ? cart(call) : total(call)}`;
    };
    t.h.before = ({ phase, agent }) => (phase === 'subtask' && agent === 'claude' ? hold.passed : undefined);
    const run = await t.start(thread.id, 'collaborate');
    await t.waitFor(() => t.service.textOf(thread.id, 'src/total.js'), 'the part of Grok');
    expect((await t.api('/api/access/claude', 'PUT', { changes: false })).status).toBe(200);
    hold.open();
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    expect((await owner(t, thread.id).open()).files.map((file) => file.path)).toEqual(['src/total.js']);
    expect(t.notices(run.id)).toContain('Claude may not change files any more, so its changes were not kept.');
    noCopies(t);
  });

  it('nothing can be applied, and right after a stop it can', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const page = owner(t, thread.id);
    await answer(t, thread.id, (call) => `One.\n\n${cart(call)}`);
    const files = page.good(await page.open());
    const reached = gate();
    t.h.script = (call) => `Two.\n\n${total(call)}`;
    t.h.before = () => (reached.open(), new Promise<void>(() => {}));
    const run = await t.start(thread.id, 'parallel', ONE);
    await reached.passed;
    expect(await page.open()).toMatchObject({ blocked: 'working' });
    expect(await page.apply(await page.open(), files)).toMatchObject({ status: 409, body: { error: { code: 'RUN_CONFLICT' } } });
    expect((await t.api(`/api/runs/${run.id}/stop`, 'POST', {})).status).toBe(200);
    // Only the first answer has a change that waits: the second one was cut off.
    expect(await page.sets()).toMatchObject([{ blocked: null, files: [{ path: 'src/cart.js' }] }]);
    expect((await page.apply(await page.open(), files)).status).toBe(200);
    expect(text(t, 'src/cart.js')).toContain('[1]');
    noCopies(t);
  });
});

it('the copy of a new answer stays when the last one is done with its notifications', async () => {
  const t = await bootChanges();
  const thread = t.conversation();
  const hold = gate();
  let sent = false;
  t.server.hooks.onRunComplete('hold', async () => {
    if (sent) return;
    await hold.passed;
    sent = true;
  });
  t.h.script = (call) => (t.calls.length === 1 ? `One.\n\n${cart(call)}` : `Two.\n\n${cart(call, '[1]', '[2]')}`);
  const one = await t.start(thread.id, 'parallel', ONE);
  await t.waitFor(() => t.server.repo.getRun(one.id)!.status === 'completed', 'the first answer');
  const seen: string[] = [];
  t.h.before = async (call) => {
    hold.open();
    await t.waitFor(() => sent, 'the notifications');
    await new Promise((resolve) => setTimeout(resolve, 30));
    seen.push(fs.readFileSync(path.join(call.req.access!.projectDir!, 'src/cart.js'), 'utf8'));
  };
  const two = await t.start(thread.id, 'parallel', ONE);
  expect((await t.finish(two.id)).status).toBe('completed');
  await t.server.engine.waitForIdle();
  expect(seen).toEqual(['export const cart = [1];\n// CART_TEXT\n']);
  expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[2]');
  noCopies(t);
});

it('300 files are applied while another conversation streams 300 files', async () => {
  const t = await bootChanges();
  writeFiles(t.projectDir, { 'long.txt': LONG });
  const [first, second] = [t.conversation(), t.conversation()];
  const [page, other] = [owner(t, first.id), owner(t, second.id)];
  await answer(t, first.id, (call) => `Done.\n\n${many(call, 299, 'first')}\n${change(call, 'long.txt', 'first', 'FIRST')}`);
  const set = await page.open();
  expect(set.files).toHaveLength(300);
  const files = page.good(set);

  // The second one changes a line of the same file, and began before the first was applied.
  t.h.script = (call) =>
    `Working on it.\n\n${many(call, 299, 'second')}\n${change(call, 'long.txt', 'last', 'LAST')}`;
  let pieces = 0;
  const begun = gate();
  t.h.during = async () => {
    pieces += 1;
    if (pieces === 50) begun.open();
    // The answer takes longer than the writing, so that both really go on together.
    if (pieces % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  };
  const run = await t.start(second.id, 'parallel', ONE);
  await begun.passed;
  const from = pieces;
  let isApplied = false;
  const applying = page.apply(set, files).finally(() => (isApplied = true));
  await t.waitFor(() => isApplied || pieces > from + 20, 'the second answer to go on');
  expect((await applying).status).toBe(200);
  expect(pieces).toBeGreaterThan(from + 20);
  expect((await t.finish(run.id)).status).toBe('completed');
  expect(Object.keys(readFiles(path.join(t.projectDir, 'first')))).toHaveLength(299);
  expect(fs.existsSync(path.join(t.projectDir, 'second'))).toBe(false);

  const next = await other.open();
  expect(next.files).toHaveLength(300);
  const wanted = other.good(next);
  // It has a version of the file from before the first yes, so the owner has to look once more.
  expect(await other.apply(next, wanted)).toMatchObject({
    status: 409, body: { error: { code: 'CHANGES_OUTDATED', files: [{ path: 'long.txt', why: 'changed_since' }] } },
  });
  expect(fs.existsSync(path.join(t.projectDir, 'second'))).toBe(false);
  const joined = await other.open();
  expect((await other.apply(joined, other.good(joined))).status).toBe(200);
  expect(text(t, 'long.txt')).toBe('FIRST\n\n\n\nLAST\n');
  noCopies(t);
}, 60_000);

describe('after changes were applied', () => {
  it('the answer can be written again, and both can be undone in the right order', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const page = owner(t, thread.id);
    const run = await answer(t, thread.id, (call) => `One.\n\n${cart(call)}`);
    const first = await page.open();
    await page.apply(first, page.good(first));

    t.h.script = (call) => `Again.\n\n${cart(call, '[1]', '[2]')}`;
    expect((await t.retry(t.answers(run)[0]!.id)).message).toMatchObject({ status: 'completed', content: 'Again.' });
    await t.server.engine.waitForIdle();
    expect((await page.sets()).map((set) => set.status)).toEqual(['applied', 'open']);
    const second = await page.open();
    expect((await page.apply(second, page.good(second))).status).toBe(200);
    expect(text(t, 'src/cart.js')).toContain('[2]');

    expect(await page.undo(first)).toMatchObject({ status: 409, body: { error: { code: 'CHANGES_OUTDATED' } } });
    expect(text(t, 'src/cart.js')).toContain('[2]');
    expect((await page.undo(second)).status).toBe(200);
    expect((await page.undo(first)).status).toBe(200);
    expect(text(t, 'src/cart.js')).toContain('cart = []');
  });

  it('the next question gets the files as they are in the folder now', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const page = owner(t, thread.id);
    writeFiles(t.projectDir, { 'long.txt': LONG });
    await answer(t, thread.id, (call) => `One.\n\n${cart(call)}\n${change(call, 'long.txt', 'first', 'FIRST')}`);
    const set = await page.open();
    await page.apply(set, page.good(set, ['src/cart.js']));
    writeFiles(t.projectDir, { 'long.txt': LONG.replace('last', 'mine') });
    const seen: Array<Record<string, string>> = [];
    t.h.before = (call) => void seen.push(readFiles(call.req.access!.projectDir!));
    await answer(t, thread.id, () => 'Two.');
    expect(seen[0]).toMatchObject({
      'src/cart.js': 'export const cart = [1];\n// CART_TEXT\n',
      // The change that still waits, joined with what the owner wrote.
      'long.txt': 'FIRST\n\n\n\nmine\n',
    });
    expect(await page.open()).toMatchObject({ files: [{ path: 'long.txt', state: 'joined', seen: false }] });
  });
});

describe('Work It Out', () => {
  it('and "One more round" read the changes that wait and leave them as they are', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const page = owner(t, thread.id);
    await answer(t, thread.id, (call) => `One.\n\n${cart(call)}`);
    const files = page.good(await page.open());
    t.h.script = () => undefined;
    const from = t.calls.length;
    const run = await t.start(thread.id, 'council');
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    const before = t.calls.length;
    expect((await t.api(`/api/runs/${run.id}/round`, 'POST', {})).status).toBe(202);
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    expect(t.calls.length).toBeGreaterThan(before);
    for (const call of t.calls.slice(from).filter(({ phase }) => phase !== 'service')) {
      expect(call.system).not.toMatch(/@@/);
      expect(call.prompt).toContain('differences in src/cart.js, changed by Claude');
      expect(call.req.access!.projectDir).toContain(t.copiesDir);
    }
    await t.server.engine.waitForIdle();
    noCopies(t);
    // The owner's look still counts, because nothing has changed.
    expect((await page.apply(await page.open(), files)).status).toBe(200);
    expect(text(t, 'src/cart.js')).toContain('[1]');
  });

  it('becomes a team that changes files when the owner asks the whole team', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const run = await answer(t, thread.id, (call) => `One.\n\n${cart(call)}`);
    t.h.script = (call) => (call.phase === 'subtask' && call.agent === 'grok' ? `Part.\n\n${total(call)}` : undefined);
    const team = await t.api<{ run: { id: string } }>(`/api/runs/${run}/escalate`, 'POST', {});
    expect(team.status).toBe(202);
    expect((await t.finish(team.body.run.id)).status).toMatch(/^completed/);
    expect(await owner(t, thread.id).open()).toMatchObject({
      runId: team.body.run.id,
      files: [{ path: 'src/cart.js', by: [{ agent: 'claude' }] }, { path: 'src/total.js', by: [{ agent: 'grok' }] }],
    });
  });
});

it('a problem that a reviewer found is still shown after the file was corrected and applied', async () => {
  const t = await bootChanges();
  const thread = t.conversation();
  const page = owner(t, thread.id);
  const plan = teamPlan();
  const [part, next] = plan.subtasks;
  const subtasks = [
    { ...part!, owner: 'claude' as const, dependsOn: [], files: ['src/cart.js'] },
    { ...next!, owner: 'grok' as const, dependsOn: [], files: ['src/total.js'] },
  ];
  t.h.script = (call) => {
    if (call.phase === 'plan') return fenced('PLAN', 'ai-collab-plan', { ...plan, subtasks });
    if (call.phase === 'subtask') return `Part.\n\n${call.agent === 'claude' ? cart(call) : total(call)}`;
    if (call.phase === 'revision') return `Better.\n\n${cart(call, '[1]', '[2]')}`;
    if (call.phase !== 'review' || call.agent !== 'grok') return undefined;
    return review({ files: [{ path: 'src/cart.js', problem: 'The list starts at one.' }] });
  };
  const run = await t.start(thread.id, 'collaborate');
  await t.finish(run.id);
  const set = await page.open();
  const found = { agent: 'grok', problem: 'The list starts at one.' };
  expect(set.files[0]).toMatchObject({ path: 'src/cart.js', checkedBy: [], findings: [{ ...found, state: 'changed' }] });
  expect(set.files[1]!.findings).toEqual([]);
  // The final answer must not call it unsolved, because it was written after the correction.
  const [final] = t.of('converge');
  expect(final!.prompt).toMatch(/problems that were found before the file was changed again.*---\n- src\/cart\.js: The list/);
  expect(final!.prompt).not.toContain('not solved yet');
  await page.apply(set, page.good(set));
  expect(text(t, 'src/cart.js')).toContain('[2]');
  expect((await page.sets())[0]).toMatchObject({
    status: 'applied', files: [{ findings: [{ ...found, state: 'changed' }] }, { findings: [] }],
  });
});

describe('two devices', () => {
  it('see what the other one decided, and nothing is applied that one of them left out', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const [phone, tablet] = [owner(t, thread.id), owner(t, thread.id)];
    await answer(t, thread.id, (call) => `Done.\n\n${cart(call)}\n${total(call)}\n${newFile(call, 'src/tax.js', 'tax')}`);
    const set = await phone.open();
    const onTablet = await tablet.open();
    const files = phone.good(set);
    expect((await tablet.look(onTablet, 'src/tax.js', false)).status).toBe(200);
    expect(await phone.apply(set, files)).toMatchObject({
      status: 409, body: { error: { code: 'CHANGES_OUTDATED', files: [{ path: 'src/tax.js', why: 'changed_since' }] } },
    });
    expect(text(t, 'src/cart.js')).toContain('cart = []');
    const now = await phone.open();
    expect(now.files.map((file) => [file.path, file.seen, file.leftOut])).toEqual([
      ['src/cart.js', true, false], ['src/tax.js', true, true], ['src/total.js', true, false],
    ]);
  });

  it('say yes at the same moment, and it is written once', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const [phone, tablet] = [owner(t, thread.id), owner(t, thread.id)];
    await answer(t, thread.id, (call) => `Done.\n\n${cart(call)}\n${total(call)}`);
    const set = await phone.open();
    const files = phone.good(set);
    const both = await Promise.all([phone.apply(set, files), tablet.apply(set, files)]);
    expect(both.map((reply) => reply.status)).toEqual([200, 200]);
    expect(both[0]!.body).toEqual(both[1]!.body);
    // One takes them back while the other one still has the old page.
    const undone = await Promise.all([phone.undo(set), tablet.undo(set)]);
    expect(undone.map((reply) => reply.status)).toEqual([200, 200]);
    expect(text(t, 'src/cart.js')).toContain('cart = []');
    expect(await tablet.apply(set, files)).toMatchObject({ status: 409, body: { error: { code: 'CHANGES_OUTDATED' } } });
    expect((await phone.sets()).map((one) => one.status)).toEqual(['undone']);
  });
});

it('a conversation that is deleted while its changes are applied: either both files are there, or none', async () => {
  for (const wait of [0, 1, 3, 6, 10, 20]) {
    const t = await bootChanges();
    const thread = t.conversation();
    const page = owner(t, thread.id);
    await answer(t, thread.id, (call) => `Done.\n\n${cart(call)}\n${total(call)}\n${many(call, 40, 'new')}`);
    const set = await page.open();
    const files = page.good(set);
    const before = readFiles(t.projectDir);
    const applying = page.apply(set, files);
    await new Promise((resolve) => setTimeout(resolve, wait));
    const deleted = await t.api<Partial<ApiErrorEnvelope>>(`/api/threads/${thread.id}`, 'DELETE', {});
    const applied = await applying;
    const isGone = deleted.status === 200;
    if (!isGone) expect(deleted.body.error!.code).toBe('CHANGES_WAITING');
    expect(applied.status === 200 || isGone, `${applied.status} ${deleted.status}`).toBe(true);
    if (applied.status === 200) {
      expect(Object.keys(readFiles(t.projectDir))).toHaveLength(Object.keys(before).length + 40);
      // Whatever became of the conversation, it can be undone on the Mac.
      const [entry] = t.server.changes.listApplied();
      expect(entry).toMatchObject({ files: 42, canUndo: true, conversation: isGone ? null : 'Changes test' });
      await t.server.changes.undo(entry!.id);
    }
    expect(readFiles(t.projectDir)).toEqual(before);
    expect(fs.existsSync(path.join(t.projectDir, 'new'))).toBe(false);
    await t.close();
  }
}, 60_000);

describe('a message that waits', () => {
  const later = (overrides: Record<string, unknown> = {}) => ({
    id: 'wait-1', content: 'And now the total', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'],
    quality: 'fast', waitsFor: 'answer', ...overrides,
  });
  const waiting = async (t: Changes, threadId: string) =>
    (await t.api<{ waiting: WaitingMessage | null }>(`/api/threads/${threadId}/waiting`)).body.waiting;

  it('goes on with the changes of the answer before it', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const [reached, hold] = [gate(), gate()];
    t.h.script = (call) => (t.calls.length === 1 ? `One.\n\n${cart(call)}` : `Two.\n\n${total(call)}\n${cart(call, '[1]', '[2]')}`);
    t.h.before = () => (t.calls.length === 1 ? (reached.open(), hold.passed) : undefined);
    await t.start(thread.id, 'parallel', ONE);
    await reached.passed;
    expect((await t.api(`/api/threads/${thread.id}/waiting`, 'POST', later())).status).toBe(202);
    hold.open();
    const run = await t.waitFor(() => t.server.repo.getRunByIdempotencyKey(thread.id, 'wait-1'), 'the second question');
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(await owner(t, thread.id).open()).toMatchObject({ runId: run.id, files: [{ path: 'src/cart.js' }, { path: 'src/total.js' }] });
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[2]');
    noCopies(t);
  });

  it('is not sent once the folder was closed, and says so', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    const [reached, hold] = [gate(), gate()];
    t.h.before = () => (reached.open(), hold.passed);
    const run = await t.start(thread.id, 'parallel', ONE);
    await reached.passed;
    await t.api(`/api/threads/${thread.id}/waiting`, 'POST', later());
    t.server.repo.setProjectChanges(t.project.id, false);
    hold.open();
    await t.finish(run.id);
    for (let i = 0; i < 400 && !(await waiting(t, thread.id))?.problem; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect((await waiting(t, thread.id))!.problem).toBe('The folder is not open for changes any more.');
    expect(t.calls).toHaveLength(1);
  });
});
