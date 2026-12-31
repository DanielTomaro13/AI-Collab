import { beforeEach, describe, expect, it } from 'vitest';
import type { MachineTool } from '../src/shared/machines.js';
import { ground, type Ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';

/** What is written down so that a workspace can go back, and so that nothing which changed in a project is missed. */

let g: Ground;
let threadId: string;
let id: string;
beforeEach(() => {
  g = ground();
  threadId = g.thread('The shop');
  id = g.store.claim(threadId, 'tag', 1).id;
});

interface Row {
  ref: string | null;
  sent_bytes: number;
  same_state: string | null;
  undo_state: string | null;
  went_back_at: number | null;
  last_answer: string | null;
}
const row = (): Row => g.db.get<Row>('SELECT ref, sent_bytes, same_state, undo_state, went_back_at, last_answer FROM machines WHERE id = ?', id)!;
const set = (columns: Partial<Row>): void => {
  for (const [name, value] of Object.entries(columns)) g.db.run(`UPDATE machines SET ${name} = ? WHERE id = ?`, value, id);
};
const state = (name: string): string => {
  g.db.run(`INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json) VALUES (?, ?, 1, 1, 1, '{}', '[]', '[]')`, name, id);
  return name;
};
/** As after going back once. */
const WENT_BACK = { ref: 'vm-b1', sent_bytes: 7, same_state: 'x-s1', undo_state: 'x-s2', went_back_at: 5, last_answer: 'a1' };

const answer = (messageId: string, o: { runId?: string; before?: string | null; at?: number; machineId?: string } = {}): void => {
  const { runId = messageId, at = 1, machineId = id, ...rest } = o;
  g.store.answerBegins({ messageId, threadId, runId, machineId, agent: 'claude', ...rest }, at);
};
const written = (messageId: string) =>
  g.db.get<{ before: string | null; on: string | null }>('SELECT before_state AS before, builds_on AS "on" FROM machine_answers WHERE message_id = ?', messageId);
const step = (messageId: string, o: { tool?: MachineTool; threadId?: string } = {}) =>
  g.store.startStep({ machineId: id, threadId, runId: 'r', messageId, agent: 'grok', tool: 'workspace_run', why: '', command: 'ls', ...o }, 2);

describe('a workspace and how it was before', () => {
  it('a new one is empty, and that is a moment to go back to', () => {
    expect(row()).toMatchObject({ ref: null, same_state: null });
    set({ sent_bytes: 7 });
    g.store.made(id, 'vm-1', SIZE, 3);
    expect(row()).toEqual({ ref: 'vm-1', sent_bytes: 0, same_state: 'empty', undo_state: null, went_back_at: null, last_answer: null });
    expect(g.store.get(id)).toMatchObject({ size: SIZE, bytes: 0, madeAt: 3, usedAt: 3 });
  });

  it('one that is made after going back to the beginning still leads back to the one from before', () => {
    set({ ...WENT_BACK, ref: null, same_state: 'empty' });
    g.store.made(id, 'vm-2', SIZE, 9);
    expect(row()).toEqual({ ...WENT_BACK, ref: 'vm-2', same_state: 'empty' });
  });

  it('one that is gone leads nowhere', () => {
    set(WENT_BACK);
    g.store.unmade(id);
    expect(row()).toEqual({ ref: null, sent_bytes: 0, same_state: 'empty', undo_state: null, went_back_at: null, last_answer: null });
  });

  it('one that is found under another name keeps its work, and is like none of the states', () => {
    set(WENT_BACK);
    g.store.moved(id, 'vm-other');
    expect(row()).toEqual({ ref: 'vm-other', sent_bytes: 7, same_state: null, undo_state: null, went_back_at: null, last_answer: 'a1' });
    expect(g.store.get(id)!.madeAt).toBe(1);
  });

  it('whatever is written into it makes it like none of the states, and takes no way back away', () => {
    set(WENT_BACK);
    g.store.touched(id);
    expect(row()).toEqual({ ...WENT_BACK, same_state: null });
  });

  it('nothing of it concerns another workspace', () => {
    set(WENT_BACK);
    const other = g.store.claim(g.thread('A trip'), 'tag', 1).id;
    g.store.made(other, 'vm-9', SIZE, 1);
    g.store.touched(other);
    g.store.moved(other, 'vm-8');
    g.store.unmade(other);
    expect(row()).toEqual(WENT_BACK);
  });
});

describe('an answer and how the workspace was before it', () => {
  it('knows the state, and whose work was the last in it', () => {
    answer('a1', { before: 'empty' });
    step('a1');
    answer('a2', { before: 'x-s1' });
    expect([written('a1'), written('a2')]).toEqual([{ before: 'empty', on: null }, { before: 'x-s1', on: 'a1' }]);
  });

  it('knows nothing where nobody says it', () => {
    answer('a1');
    expect(written('a1')).toEqual({ before: null, on: null });
  });

  it('a second try keeps what the first one knew', () => {
    answer('a1', { before: 'x-s1' });
    step('a1');
    g.store.answerEnds('a1', { by: 'away' }, 2);
    answer('a1', { before: 'x-s2', at: 3 });
    expect(written('a1')).toEqual({ before: 'x-s1', on: null });
    expect(g.store.answer('a1')).toMatchObject({ endedBy: null });
  });

  it('all answers of a run lead back to before its question', () => {
    answer('a1', { runId: 'relay', before: 'x-s1', at: 1 });
    step('a1');
    answer('a2', { runId: 'relay', before: 'x-s2', at: 2 });
    step('a2');
    answer('a3', { runId: 'relay', at: 3 });
    expect(['a1', 'a2', 'a3'].map(written)).toEqual([{ before: 'x-s1', on: null }, { before: 'x-s1', on: 'a1' }, { before: 'x-s1', on: 'a2' }]);
    answer('b1', { runId: 'another', before: 'x-s3', at: 4 });
    expect(written('b1')).toEqual({ before: 'x-s3', on: 'a2' });
  });

  it('a later one knows no more than the first, when nobody could keep how it was before that', () => {
    for (const [nr, first] of [null, 'no_room'].entries()) {
      answer(`a${nr}`, { runId: `r${nr}`, before: first, at: 1 });
      answer(`b${nr}`, { runId: `r${nr}`, before: 'x-s2', at: 2 });
      expect(written(`b${nr}`)!.before).toBe(first);
    }
  });

  it('when the same run is asked again after going back, the answers that were taken back do not count', () => {
    answer('a1', { runId: 'relay', before: 'x-s1', at: 1 });
    g.db.run('UPDATE machine_answers SET taken_back_at = 2');
    answer('a2', { runId: 'relay', before: 'x-s2', at: 3 });
    expect(written('a2')!.before).toBe('x-s2');
  });

  it('a run that has got another workspace meanwhile does not lead back into the old one', () => {
    answer('a1', { runId: 'relay', before: 'x-s1', machineId: 'gone' });
    answer('a2', { runId: 'relay', before: 'empty' });
    expect(written('a2')!.before).toBe('empty');
  });

  it('keeps what was told of the project, also over a second try', () => {
    const told = (messageId: string) =>
      JSON.parse(g.db.get<{ json: string | null }>('SELECT project_json AS json FROM machine_answers WHERE message_id = ?', messageId)!.json ?? 'null') as unknown;
    const begin = (messageId: string, notes?: string[]) =>
      g.store.answerBegins({ messageId, threadId, runId: 'r', machineId: id, agent: 'claude', ...(notes ? { project: { name: 'shop', files: 4, notes } } : {}) }, 1);
    begin('a1', ['In: 4 files.']);
    begin('a1', []);
    begin('a1', ['Brought in: a.ts.', 'In: 4 files.']);
    expect(told('a1')).toEqual({ name: 'shop', files: 4, notes: ['In: 4 files.', 'Brought in: a.ts.'] });
    begin('a1');
    expect(told('a1')).toMatchObject({ name: 'shop' });
    begin('a2');
    expect(told('a2')).toBeNull();
  });
});

describe('the first thing that an answer does', () => {
  const project = (o: { state?: string; madeAt?: number; thread?: string } = {}): void => {
    const { state: how = 'in', madeAt = 3, thread = threadId } = o;
    g.db.run(
      `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, made_at) VALUES (?, 'p', '/work/shop', 'shop', ?, 1, ?)`,
      thread, how, madeAt,
    );
  };
  const unseen = (thread = threadId): unknown =>
    JSON.parse(g.db.get<{ json: string }>('SELECT unseen_json AS json FROM machine_projects WHERE thread_id = ?', thread)!.json);
  beforeEach(() => g.store.made(id, 'vm-1', SIZE, 3));

  it('is work in the workspace, whatever comes of it', () => {
    set({ same_state: state(`${id}-s1`), undo_state: state(`${id}-s2`) });
    const { id: stepId } = step('a1');
    expect(row()).toMatchObject({ same_state: null, undo_state: `${id}-s2`, last_answer: 'a1' });
    expect(g.store.step(stepId)).toMatchObject({ state: 'running', messageId: 'a1' });
  });

  it('is written down with everything that follows from it, or not at all', () => {
    project();
    expect(() => step('a1', { threadId: 'nobody' })).toThrow(/FOREIGN KEY/);
    expect(row()).toMatchObject({ same_state: 'empty', last_answer: null });
    expect(unseen()).toEqual([]);
    g.db.exec('CREATE TEMP TRIGGER full BEFORE INSERT ON machine_steps BEGIN SELECT RAISE(ABORT, \'disk full\'); END');
    expect(() => step('a1')).toThrow('disk full');
    expect(row()).toMatchObject({ same_state: 'empty', last_answer: null });
    expect(unseen()).toEqual([]);
  });

  it('is to be looked at in the project, once for each answer and in their order', () => {
    project();
    step('a1');
    step('a1', { tool: 'workspace_write' });
    step('a2');
    step('a1');
    expect(unseen()).toEqual([{ runId: 'r', messageId: 'a1', agent: 'grok' }, { runId: 'r', messageId: 'a2', agent: 'grok' }]);
  });

  it('says nothing about a project that is not in there', () => {
    const other = g.thread('A trip');
    project({ thread: other });
    for (const o of [{ state: 'wanted' }, { state: 'out' }, { madeAt: 2 }]) {
      project(o);
      step('a1');
      expect(unseen(), JSON.stringify(o)).toEqual([]);
      g.db.run('DELETE FROM machine_projects WHERE thread_id = ?', threadId);
    }
    expect(unseen(other)).toEqual([]);
  });
});
