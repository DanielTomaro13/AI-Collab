import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { LinkedWiden } from '../src/server/linked/widen.js';
import { MemoryStore } from '../src/server/memory/store.js';
import type { ProviderId } from '../src/shared/types.js';
import { addLinked, STUDY } from './linked-harness.js';
import { backUp, dbOf, newRoot, removeRoots, restore } from './restore-harness.js';

afterEach(removeRoots);

const AS_IT_WAS = 'The memory is as it was when this backup was made.';

/** Something in the data of an app that does not run. */
function inData<T>(root: string, work: (memory: MemoryStore, db: DbClient) => T): T {
  fs.mkdirSync(path.dirname(dbOf(root)), { recursive: true });
  const db = new DbClient(dbOf(root));
  try {
    return work(new MemoryStore(db), db);
  } finally {
    db.close();
  }
}

/** A sentence that waits for an answer. */
function suggest(memory: MemoryStore, db: DbClient, text: string): string {
  const repo = new Repository(db);
  const { id: threadId } = repo.createThread({ title: 'Plans' });
  const { id: messageId } = repo.createMessage({ threadId, role: 'user', kind: 'prompt', content: text });
  const { run } = repo.createRun({ threadId, triggerMsgId: messageId, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'completed' });
  expect(memory.addSuggestion({ runId: run.id, threadId, messageId, agent: null, text })).toBe(true);
  return memory.view().waiting.find((one) => one.text === text)!.id;
}
const write = (memory: MemoryStore, id: string, text: string, agent: ProviderId | null = null) => memory.save(id, { text, agent, basedOn: null });
const textsOf = (root: string): string[] => inData(root, (memory) => memory.lines().map(({ text }) => text));
const suggests = (root: string): boolean => inData(root, (memory) => memory.view().suggests);

/** Three lines, one of them only for a linked AI, one no, one sentence that waits, and suggestions are on. */
async function withCopy() {
  const root = newRoot();
  const copy = path.join(root, 'copy.db');
  inData(root, (memory, db) => {
    addLinked(db, STUDY);
    write(memory, 'line-0001', 'Use euros.');
    write(memory, 'line-0002', 'Keep it short.', 'claude');
    write(memory, 'line-0003', 'Answer in German.', STUDY.id);
    memory.setSuggests(true);
    memory.answer(suggest(memory, db, 'Never use tables.'), { act: 'no' });
    suggest(memory, db, 'Always show the sum.');
  });
  await backUp(root, copy);
  return { root, copy };
}

describe('what is remembered, in an older backup', { timeout: 60_000 }, () => {
  it('is as it was then, and the command says what had been deleted since', async () => {
    const { root, copy } = await withCopy();
    inData(root, (memory) => {
      memory.remove('line-0001');
      memory.save('line-0002', { text: 'Keep it very short.', agent: 'claude', basedOn: memory.lines()[0]!.updatedAt });
      write(memory, 'line-0004', 'Written later.');
    });
    expect(await restore(root, copy)).toContain(`${AS_IT_WAS} 1 thing that you had deleted since is in it again. Look at it under Your AIs.\n`);
    expect(textsOf(root)).toEqual(['Use euros.', 'Keep it short.', 'Answer in German.']);
    inData(root, (memory) => memory.clear());
    expect(await restore(root, copy)).toContain('3 things that you had deleted since are in it again.');
    // Nothing is different: nothing to say.
    expect(await restore(root, copy)).not.toMatch(/memory|remember/i);
  });

  it('counts a no from then and from now, and asks for nothing that waited', async () => {
    const { root, copy } = await withCopy();
    inData(root, (memory, db) => memory.answer(suggest(memory, db, 'Write everything in blue.'), { act: 'no' }));
    await restore(root, copy);
    const inARow = () => inData(root, (_memory, db) => db.get<{ n: number }>('SELECT noes_in_row AS n FROM memory_state')!.n);
    expect(inARow()).toBe(2);
    inData(root, (memory) => {
      expect(memory.view()).toMatchObject({ waiting: [], suggests: true, refused: 2 });
      expect(['Never use tables.', 'Write everything in blue.', 'Always show the sum.'].map((text) => memory.isRefused(text))).toEqual([true, true, false]);
    });
    inData(root, (memory, db) => memory.answer(suggest(memory, db, 'Always say hello.'), { act: 'yes' }));
    expect(inARow()).toBe(0);
    await restore(root, copy);
    expect(inARow()).toBe(1);
  });

  it('suggests something only when that was on then and is on now', async () => {
    const { root, copy } = await withCopy();
    await restore(root, copy);
    expect(suggests(root)).toBe(true);
    inData(root, (memory) => memory.setSuggests(false));
    await restore(root, copy);
    expect(suggests(root)).toBe(false);

    const off = path.join(root, 'off.db');
    await backUp(root, off);
    inData(root, (memory) => memory.setSuggests(true));
    await restore(root, off);
    expect(suggests(root)).toBe(false);
  });

  it('has nothing for an AI that was removed since', async () => {
    const { root, copy } = await withCopy();
    inData(root, (_memory, db) => new LinkedWiden(db).remove(STUDY.id as 'own:x'));
    expect(await restore(root, copy)).not.toContain('memory');
    expect(textsOf(root)).toEqual(['Use euros.', 'Keep it short.']);
  });

  it.each(['where the app never ran', 'where it has run before'])('comes along to another Mac, %s, and suggests nothing there', async (where) => {
    const { copy } = await withCopy();
    const other = newRoot();
    if (where === 'where it has run before') inData(other, (memory) => memory.setSuggests(true));
    expect(await restore(other, copy)).toContain(`${AS_IT_WAS} Suggestions are off until you switch them on again. Look at it under Your AIs.\n`);
    expect(textsOf(other)).toEqual(['Use euros.', 'Keep it short.', 'Answer in German.']);
    expect(suggests(other)).toBe(false);
  });

  it('is as it was before the restore when that is taken back', async () => {
    const { root, copy } = await withCopy();
    inData(root, (memory) => {
      memory.clear();
      write(memory, 'line-0004', 'Written later.');
    });
    const before = inData(root, (memory) => memory.view());
    await restore(root, copy);
    const backups = path.join(path.dirname(dbOf(root)), 'backups');
    const kept = fs.readdirSync(backups).find((name) => name.startsWith('pre-restore-'))!;
    expect(await restore(root, path.join(backups, kept))).not.toContain('memory');
    expect(inData(root, (memory) => memory.view())).toEqual(before);
  });

  it('may be from before there was a memory', async () => {
    const { root, copy } = await withCopy();
    const old = new DbClient(copy);
    old.exec(`DROP TABLE memory_lines; DROP TABLE memory_suggestions; DROP TABLE memory_refusals; DROP TABLE memory_state;
      ALTER TABLE messages DROP COLUMN typed; DELETE FROM schema_migrations WHERE version LIKE '017%'`);
    old.close();
    expect(await restore(root, copy)).toContain(
      'This backup is from before your AIs could remember something. It does not have the 3 things that they remember now.\n',
    );
    expect(inData(root, (memory) => memory.view())).toEqual({ lines: [], waiting: [], suggests: false, refused: 0 });
  });
});
