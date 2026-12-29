import { describe, expect, it } from 'vitest';
import { allowChangesCommand } from '../src/shared/access.js';
import { FILE_REASONS, type ChangedFile, type ChangeSet, type DiffRow } from '../src/shared/changes.js';
import { ApiClientError } from '../src/web/lib/api.js';
import {
  cutLine,
  describeChangeError,
  describeClash,
  describeFinding,
  describeKind,
  differentPart,
  filesPerAgent,
  forDevice,
  groupNotCopied,
  inOrder,
  isGood,
  isWaiting,
  listMisfits,
  LONG_LINE,
  lookKey,
  nextWaiting,
  REASON_WORDS,
  toBlocks,
  withLooks,
} from '../src/web/lib/changes.js';

const file = (path: string, rest: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  kind: 'changed',
  movedWith: null,
  added: 1,
  removed: 1,
  digest: `d-${path}`,
  seen: false,
  leftOut: false,
  state: 'ok',
  problem: null,
  marks: [],
  by: [{ agent: 'claude', about: 'Why', messageId: 'm' }],
  checkedBy: [],
  findings: [],
  ...rest,
});

const setOf = (files: ChangedFile[]): ChangeSet => ({
  id: 's',
  number: 1,
  runId: 'r',
  folder: 'shop',
  status: 'open',
  blocked: null,
  canUndo: false,
  note: null,
  notCopied: { files: [{ path: '.env', why: 'secret_name' }], counts: { secret_name: 1 } },
  files,
  createdAt: 0,
  decidedAt: null,
});

const finding = { agent: 'grok', problem: 'Tax is taken twice.', solvedBy: null } as const;

describe('going through changed files', () => {
  it('puts files that need a closer look first, and keeps their place whatever the owner says', () => {
    const files = [
      file('a.js'),
      file('b.js', { marks: ['starts_programs'] }),
      file('c.js', { findings: [{ ...finding, state: 'solved' }] }),
      file('d.js', { findings: [{ ...finding, state: 'open' }] }),
      file('e.js', { state: 'joined' }),
    ];
    const order = ['b.js', 'd.js', 'e.js', 'a.js', 'c.js'];
    expect(inOrder(files).map((f) => f.path)).toEqual(order);
    expect(inOrder(files.map((f) => ({ ...f, seen: true }))).map((f) => f.path)).toEqual(order);
  });

  it('counts only what was looked at, is not left out and can be written', () => {
    expect(isGood(file('a', { seen: true }))).toBe(true);
    expect(isGood(file('a'))).toBe(false);
    expect(isGood(file('a', { seen: true, leftOut: true }))).toBe(false);
    expect(isGood(file('a', { seen: true, state: 'clash' }))).toBe(false);
    expect(isWaiting(file('a', { seen: true, state: 'clash' }))).toBe(true);
    expect(isWaiting(file('a', { leftOut: true, state: 'clash' }))).toBe(false);
  });

  it('goes on after the file that was looked at, and then from the start', () => {
    const files = [file('a'), file('b', { seen: true }), file('c'), file('d', { leftOut: true })];
    expect(nextWaiting(files, null)?.path).toBe('a');
    expect(nextWaiting(files, 'a')?.path).toBe('c');
    expect(nextWaiting(files, 'c')?.path).toBe('a');
    expect(nextWaiting([file('a')], 'a')).toBeNull();
  });

  it('shows a tap at once, but only for the version that was on screen', () => {
    const old = file('a');
    const looks = new Map([[lookKey('s', old), { keep: true }]]);
    expect(withLooks(setOf([old]), looks).files[0]).toMatchObject({ seen: true, leftOut: false });
    expect(withLooks(setOf([{ ...old, digest: 'new' }]), looks).files[0]).toMatchObject({ seen: false });
  });

  it('counts a file once for each agent that worked on it', () => {
    const by = (agent: 'claude' | 'grok') => ({ agent, about: '', messageId: agent });
    const files = [file('a', { by: [by('claude'), by('grok'), by('claude')] }), file('b'), file('b')];
    expect(filesPerAgent(files)).toEqual([
      { agent: 'claude', files: 2 },
      { agent: 'grok', files: 1 },
    ]);
  });
});

describe('words for changed files', () => {
  it('has a sentence for every reason', () => {
    for (const reason of FILE_REASONS) expect(REASON_WORDS[reason], reason).toMatch(/^[A-Z].*\.$/);
  });

  it('says what became of a finding', () => {
    const where = file('a');
    expect(describeFinding({ ...finding, state: 'open' }, where)).toEqual({
      found: 'Grok found: Tax is taken twice.',
      then: '',
    });
    expect(describeFinding({ ...finding, state: 'changed' }, where).then).toBe(
      'Claude changed the file after that. Nobody has checked it again.',
    );
    // Next to "Checked by Grok, nothing found." the other sentence would not be true.
    expect(describeFinding({ ...finding, state: 'changed' }, file('a', { checkedBy: ['grok'] })).then).toBe(
      'Claude changed the file after that. Nobody has said that it is solved.',
    );
    expect(describeFinding({ ...finding, state: 'changed' }, file('a', { findings: [{ ...finding, state: 'open' }] })).then).toBe(
      'Claude changed the file after that. Nobody has said that it is solved.',
    );
    expect(describeFinding({ ...finding, state: 'solved', solvedBy: 'codex' }, where).then).toBe('Solved, says ChatGPT.');
  });

  it('names a file that is new, deleted or moved', () => {
    expect(describeKind(file('a'))).toBeNull();
    expect(describeKind(file('a', { kind: 'new' }))).toBe('New file');
    expect(describeKind(file('a', { kind: 'deleted' }))).toBe('Will be deleted');
    expect(describeKind(file('a', { kind: 'deleted', movedWith: 'lib/a' }))).toBe('Moves to lib/a');
    // What was left out does not happen, and what was applied has happened.
    expect(describeKind(file('a', { kind: 'deleted', leftOut: true }))).toBe('Stays as it is');
    expect(describeKind(file('a', { kind: 'deleted' }), true)).toBe('Deleted');
    expect(describeKind(file('a', { kind: 'deleted', movedWith: 'lib/a' }), true)).toBe('Moved to lib/a');
    expect(describeKind(file('lib/a', { kind: 'new', movedWith: 'a' }))).toBe('Moved here from a');
  });

  it('says why a file cannot be written', () => {
    expect(describeClash(file('src/a.js', { problem: 'same_lines' }))).toBe(
      'Somebody at the Mac and Claude changed the same lines of a.js.',
    );
    expect(describeClash(file('src/a.js', { problem: 'gone' }))).toBe(
      'a.js cannot be changed any more. It was deleted or moved on the Mac.',
    );
  });

  it('turns errors into what happened to the folder', () => {
    const outdated = (files: ApiClientError['files'], code = 'CHANGES_OUTDATED') =>
      new ApiClientError({ message: 'Server words.', status: 409, code, files });
    const changed = [{ path: 'src/a.js', why: 'changed_since' as const }];
    expect(describeChangeError(outdated(changed), 'undo')).toBe('a.js was changed after that. Nothing was put back.');
    expect(describeChangeError(outdated(changed), 'apply')).toBe(
      'a.js was changed on the Mac meanwhile. Nothing was written. Look again.',
    );
    expect(describeChangeError(outdated([{ path: 'b.js', why: 'gone' }]), 'apply')).toBe(
      'b.js: It was deleted or moved on the Mac. Nothing was written.',
    );
    expect(describeChangeError(outdated(undefined, 'CHANGES_CLOSED'), 'apply')).toBe(
      'Server words. Nothing was written.',
    );
    expect(describeChangeError(outdated(undefined, 'RUN_CONFLICT'), 'undo')).toBe(
      'Agents are still working. Nothing was put back.',
    );
    const trouble = new ApiClientError({ message: 'The disk may be full.', status: 500, code: 'INTERNAL_ERROR' });
    expect(describeChangeError(trouble, 'apply')).toBe('The disk may be full.');
    // Without an answer nobody knows, so nothing is promised.
    const silent = new ApiClientError({ message: 'No answer', status: 0, code: 'NETWORK_ERROR' });
    expect(describeChangeError(silent, 'apply')).toContain('it is not known whether this worked');
  });

  it('writes the command so that it works for every name of a folder', () => {
    expect(allowChangesCommand('shop')).toBe('npm run projects -- changes shop on');
    expect(allowChangesCommand('my shop')).toBe("npm run projects -- changes 'my shop' on");
    expect(allowChangesCommand("Tom's")).toBe("npm run projects -- changes 'Tom'\\''s' on");
  });

  it('lists what is not in the copy by reason, the most frequent first', () => {
    const files = [{ path: '.env', why: 'secret_name' as const }];
    expect(groupNotCopied({ files, counts: { secret_name: 1, not_text: 16 } })).toEqual([
      { why: 'not_text', count: 16, paths: [] },
      { why: 'secret_name', count: 1, paths: ['.env'] },
    ]);
  });

  it('finds the changes of a run that did not fit', () => {
    const message = (runId: string, outcome: 'used' | 'failed' | 'refused') =>
      ({ runId, agentId: 'grok', activity: [{ kind: 'change_file', outcome, detail: 'a.js: why' }] }) as never;
    expect(listMisfits([message('r', 'used'), message('r', 'refused'), message('r', 'failed'), message('other', 'failed')], 'r')).toEqual([
      { agent: 'grok', detail: 'a.js: why' },
    ]);
  });
});

describe('the rows of a file', () => {
  const row = (kind: DiffRow['kind'], text: string): DiffRow => ({ kind, line: 1, text });

  it('puts lines together that belong together', () => {
    const blocks = toBlocks([
      row('same', 'a'),
      row('removed', 'b'),
      row('removed', 'c'),
      row('added', 'd'),
      row('skipped', ''),
      row('skipped', ''),
    ]);
    expect(blocks.map((b) => [b.kind, b.rows.length])).toEqual([
      ['same', 1],
      ['removed', 2],
      ['added', 1],
      ['skipped', 1],
      ['skipped', 1],
    ]);
    // Two old lines and one new one: nobody can say which belongs to which.
    expect(blocks[1]!.parts).toBeUndefined();
  });

  it('marks the words that differ, in every script', () => {
    const show = (before: string, after: string) => {
      const parts = differentPart(before, after);
      return parts && [before.slice(...parts.before), after.slice(...parts.after)];
    };
    expect(show('The price is 10 euros.', 'The price is 12 euros.')).toEqual(['10', '12']);
    expect(show('Hello world', 'Hello new world')).toEqual(['', 'new ']);
    expect(show('המחיר הוא 10 שקלים.', 'המחיר הוא 12 שקלים.')).toEqual(['10', '12']);
    expect(show('const a = 1;', 'const a[U+200B] = 1;')).toEqual(['', '[U+200B]']);
    expect(show('Something else', 'Not alike at all')).toBeNull();
    expect(show('same', 'same')).toBeNull();
  });

  it('cuts a very long line without cutting a character in two', () => {
    const text = `${'x'.repeat(LONG_LINE - 1)}😀${'y'.repeat(10)}`;
    expect(cutLine(text)).toBe('x'.repeat(LONG_LINE - 1));
    expect(cutLine('z'.repeat(LONG_LINE + 5))).toHaveLength(LONG_LINE);
  });
});

describe('the copy on this device', () => {
  it('keeps enough for the card and nothing an agent wrote about the files', () => {
    const saved = forDevice(setOf([file('src/a.js', { findings: [{ ...finding, state: 'open' }] })]));
    expect(saved.files[0]).toMatchObject({ path: 'src/a.js', findings: [], by: [{ agent: 'claude', about: '' }] });
    expect(saved.notCopied).toEqual({ files: [], counts: {} });
  });
});
