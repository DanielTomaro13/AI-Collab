import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileMeant, filesNamed, mayName } from '../src/server/changes/rules.js';
import type { ChangedSoFar } from '../src/server/changes/types.js';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { addUsage, describeResult, joinRounds, joinTexts, partsOwning, RunCopy, wantedFiles } from '../src/server/orchestrator/run-changes.js';
import { moveFileParts } from '../src/server/orchestrator/teamwork.js';
import { TurnRecorder } from '../src/server/orchestrator/turn-sources.js';
import type { ProviderId } from '../src/shared/types.js';
import { bootChanges } from './changes-engine.js';
import { closeAll } from './engine-harness.js';

afterEach(closeAll);

const NOTHING = { changed: [], failed: [], activity: [], problem: null };

describe('the words around changes', () => {
  it('name a few files and count the others', () => {
    const changed = ['a.js', 'b.js', 'c.js', 'd.js'];
    expect(describeResult({ ...NOTHING, changed: ['a.js'] })).toBe('Changed a.js.');
    expect(describeResult({ ...NOTHING, changed })).toBe('Changed a.js, b.js, c.js and d.js.');
    expect(describeResult({ ...NOTHING, changed: [...changed, 'e.js'] })).toBe('Changed a.js, b.js, c.js and 2 more files.');
  });

  it('say that nothing was changed', () => {
    const failed = [{ path: 'a.js', why: 'old_text_missing' as const }];
    expect(describeResult({ ...NOTHING, failed })).toBe('The change to a.js did not fit, so nothing was changed.');
    expect(describeResult({ ...NOTHING, problem: 'too_many' })).toMatch(/could not be used/);
    expect(describeResult(NOTHING)).toBe('');
  });

  it('join the texts of two rounds', () => {
    expect(joinTexts('', 'a ')).toBe('a ');
    expect(joinTexts('a\n', '\nb')).toBe('a\n\nb');
    // A linked AI may say the first one again, and more.
    expect(joinRounds('Let me\nlook.', 'Let me look.  It fits.')).toBe('Let me look.  It fits.');
    expect(joinRounds('Yes', 'Yesterday it did not fit.')).toBe('Yes\n\nYesterday it did not fit.');
    expect([joinRounds('a', ''), joinRounds('', 'a')]).toEqual(['a', 'a']);
    expect(joinTexts('a\n', ' ')).toBe('a\n');
  });
});

it('adds up what the rounds used and leaves out what nobody reported', () => {
  expect(addUsage([{ inputTokens: 1, costUsd: 0.5 }, { inputTokens: 2 }])).toEqual({ inputTokens: 3, costUsd: 0.5 });
  expect(addUsage([])).toEqual({});
});

it('keeps the answer when its changes cannot be saved, and tells the owner', async () => {
  const t = await bootChanges();
  const told: string[] = [];
  const { signal } = new AbortController();
  const copy = new RunCopy({
    service: t.server.changes,
    runId: 'run',
    threadId: 'thread',
    snapshot: undefined,
    getProject: () => undefined,
    signal,
    tell: (message) => told.push(message),
    logger: t.server.logger,
  });
  const turn = { rules: '', show: String, take: (text: string) => ({ shown: text, followUp: null }) };
  const commit = () => Promise.reject(new Error('database or disk is full'));
  expect(await copy.commit({ ...turn, commit }, 'claude', signal)).toEqual({
    changed: [],
    failed: [],
    activity: [{ kind: 'change_file', outcome: 'refused' }],
    problem: 'failed',
  });
  expect(told).toEqual(['The file changes of Claude could not be kept. Try again.']);
});

it('lists changes before other activity and keeps to the limit', () => {
  const recorder = new TurnRecorder({ secretGuardMode: 'off', projectDir: null });
  for (let i = 0; i < 80; i += 1) recorder.addActivity({ kind: 'web_search', detail: `search ${i}`, outcome: 'used' });
  recorder.addChanges([{ kind: 'change_file', detail: 'a.js', outcome: 'failed' }]);
  expect(recorder.activity).toHaveLength(60);
  expect(recorder.activity[0]).toMatchObject({ kind: 'change_file', detail: 'a.js' });
});

const changed = (file: string, agent: ProviderId, messageId: string, findings = 0): ChangedSoFar => ({
  path: file,
  kind: 'changed',
  by: [{ agent, messageId }],
  findings: Array.from({ length: findings }, () => ({ agent: 'grok' as const, problem: 'p' })),
});

it('sends files of the part first, then those with problems, then those of others', () => {
  const files = [changed('own.js', 'claude', 'm1'), changed('other.js', 'grok', 'm2'), changed('bad.js', 'claude', 'm1', 1)];
  expect(wantedFiles(files, 'claude', ['plan.js'])).toEqual(['plan.js', 'bad.js', 'other.js', 'own.js']);
});

it('finds the part that a problem in a file goes back to', () => {
  const parts = [
    { id: 's1', messageId: 'm1', owner: 'claude' as const, files: ['a.js'] },
    { id: 's2', messageId: 'm2', owner: 'grok' as const, files: ['b.js'] },
  ];
  const files = [changed('a.js', 'grok', 'm2'), changed('c.js', 'claude', 'older'), changed('d.js', 'codex', 'x')];
  // Who wrote it counts more than whose file it was to be.
  expect([...partsOwning(['`./a.js`'], files, parts)]).toEqual(['s2']);
  expect([...partsOwning(['b.js'], files, parts)]).toEqual(['s2']);
  expect([...partsOwning(['c.js'], files, parts)]).toEqual(['s1']);
  expect([...partsOwning(['d.js', 'nowhere.js'], files, parts)]).toEqual([]);
});

describe('the file that a model means', () => {
  const meant = (written: string, changed: string[], others: string[] = []) =>
    fileMeant(written, {
      changed,
      inCopy: (name) => [...changed, ...others].find((file) => file === name) ?? null,
      folders: ['/tmp/copies/run', 'shop'],
    });

  it('is the one that is written exactly, before any other', () => {
    expect(meant('a.js:12', ['a.js', 'a.js:12'])).toBe('a.js:12');
    expect(meant('shop/a.js', ['a.js'], ['shop/a.js'])).toBe('shop/a.js');
    expect(meant('/tmp/copies/run/src/a.js#L3-L7', ['src/a.js'])).toBe('src/a.js');
    expect(meant('Src/A.js', ['src/a.js', 'Src/A.js'])).toBe('Src/A.js');
  });

  it('is found by its name alone only when there is no doubt', () => {
    expect(meant('index.js', ['src/index.js'])).toBe('src/index.js');
    expect(meant('index.js', ['src/index.js', 'test/index.js'])).toBeNull();
    // The problem is in the other file, which nobody changed.
    expect(meant('index.js', ['src/index.js'], ['index.js'])).toBe('index.js');
    expect(meant('lib/index.js', ['src/index.js'])).toBeNull();
    expect(meant('', ['src/index.js'])).toBeNull();
  });
});

it('finds the changed files that a sentence names', () => {
  const files = ['src/a.js', 'lib/a.js', 'src/(b) c.js', 'bin/run', 'LICENSE', 'docs/Über.md'];
  expect(filesNamed('src/a.js: wrong on line 3.', files)).toEqual(['src/a.js', 'lib/a.js']);
  expect(filesNamed('In `A.js`, and in (b) c.js.', files)).toEqual(['src/a.js', 'lib/a.js', 'src/(b) c.js']);
  expect(filesNamed('Look at docs/u\u0308ber.md and bin/run', files)).toEqual(['bin/run', 'docs/Über.md']);
  expect(filesNamed('The tests do not run, the license is missing, and data.js and a.json are wrong.', files)).toEqual([]);
  expect(filesNamed('', files)).toEqual([]);
  // A name without a dot is not certain, but the sentence could be about it.
  const could = (sentence: string) => files.filter((file) => mayName(sentence, file));
  expect(could('LICENSE does not go with a.js.')).toEqual(['src/a.js', 'lib/a.js', 'LICENSE']);
  expect(could('The tests do not run, and licenses are missing.')).toEqual(['bin/run']);
});

it('shares parts with files between the agents that may change them', () => {
  const part = (id: string, owner: ProviderId, files?: string[]) => ({
    id,
    title: id,
    owner,
    role: '',
    instructions: '',
    dependsOn: [],
    ...(files ? { files } : {}),
  });
  const { subtasks, moved } = moveFileParts(
    [part('a', 'grok', ['a']), part('b', 'grok', ['b']), part('c', 'grok'), part('d', 'claude', ['d'])],
    ['claude', 'codex'],
  );
  expect(subtasks.map(({ owner }) => owner)).toEqual(['codex', 'claude', 'grok', 'claude']);
  expect(moved).toHaveLength(2);
  expect(moveFileParts([part('a', 'grok', ['a'])], []).moved).toEqual([]);
});

describe('the mock agents', () => {
  async function boot() {
    const t = await bootChanges();
    for (const agent of ['antigravity', 'claude', 'grok', 'codex'] as const) {
      (t.server.adapters.getAdapter(agent) as MockProviderAdapter).setFaultOptions({ customResponse: null });
    }
    const say = async (content: string, more: Parameters<typeof t.start>[2] = {}, threadId = t.conversation().id) => {
      const run = await t.start(threadId, 'parallel', { selectedAgents: ['claude'], content, ...more });
      expect((await t.finish(run.id)).status).toMatch(/^completed/);
      return { run, threadId, files: t.service.waiting(threadId) };
    };
    return { t, say };
  }

  it('change, add and delete files when the message asks for it', async () => {
    const { t, say } = await boot();
    const { files, run } = await say('Change src/cart.js and add src/new.css, then delete README.md');
    expect([...files.keys()].sort()).toEqual(['README.md', 'src/cart.js', 'src/new.css']);
    expect(files.get('README.md')!.after).toBeNull();
    expect(files.get('src/cart.js')!.after).toContain('Claude was here');
    expect(t.answers(run.id)[0]!.content).toMatch(/Claude Architectural Analysis/);
    expect(t.answers(run.id)[0]!.content).not.toMatch(/@@|CART_TEXT/);
    expect((await say('Hello there')).files.size).toBe(0);
  });

  it('write many files, and try again when a change does not fit', async () => {
    const { t, say } = await boot();
    expect((await say('Change 30 files')).files.size).toBe(30);
    const before = t.calls.length;
    expect((await say('Change src/cart.js in a way that does not fit')).files.size).toBe(1);
    expect(t.calls.length - before).toBe(2);
  });

  it('work without file tools', async () => {
    const { t, say } = await boot();
    t.withoutTools('codex');
    const { files, run } = await say('Change src/total.js', { selectedAgents: ['codex'] });
    expect(files.get('src/total.js')!.after).toContain('ChatGPT was here');
    expect(t.shown(run.threadId)).not.toContain('TOTAL_TEXT');
  });

  it('share the files in a team, and find a problem in one', async () => {
    const { t } = await boot();
    const thread = t.conversation();
    fs.writeFileSync(path.join(t.projectDir, 'z.txt'), 'z\n');
    const run = await t.start(thread.id, 'collaborate', { content: 'Change the shop and find a problem' });
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    const files = t.service.waiting(thread.id);
    expect(files.size).toBe(3);
    expect([...files.values()].some(({ findings }) => findings.length > 0)).toBe(true);
    expect(t.of('revision').length).toBeGreaterThan(0);
  });

  it('share as many files as the message says', async () => {
    const { t } = await boot();
    const thread = t.conversation();
    const run = await t.start(thread.id, 'collaborate', { content: 'Change 30 files' });
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    const authors = [...t.service.waiting(thread.id).values()].map(({ by }) => by.map(({ agent }) => agent).join());
    expect(authors).toHaveLength(30);
    for (const agent of ['antigravity', 'claude', 'grok']) expect(authors.filter((by) => by === agent)).toHaveLength(10);
  });
});
