import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { LinkedWiden, type NewLinkedAi } from '../src/server/linked/widen.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { MAX_LINKED } from '../src/shared/linked.js';

let db: DbClient;
let store: LinkedStore;
let widen: LinkedWiden;
let now = 1_000;
beforeEach(() => {
  db = new DbClient(':memory:');
  [store, widen] = [new LinkedStore(db), new LinkedWiden(db, () => now)];
});
afterEach(() => db.close());

const add = (name: string, over: Partial<NewLinkedAi> = {}) =>
  widen.add({ name, choice: 'ollama', speaks: 'ollama', place: 'this-mac', placeName: 'Ollama', address: 'http://127.0.0.1:11434', byItself: true, settings: { models: { fast: 'small:8b', deep: 'small:8b' } }, ...over });

describe('an AI that is linked', () => {
  it('is off until it answered once, whatever it is given', () => {
    const { id } = add('Study', { settings: { testedAt: 5 } });
    expect(store.get(id)).toMatchObject({ name: 'Study', short: 'study', letters: 'St', isOn: false, byItself: true, settings: { testedAt: null } });
    expect(() => store.setOn(id, true)).toThrow('Study was not tested yet.');
    now = 2_000;
    expect(widen.passed(id, { reads: 100, writes: 10 }, false)).toMatchObject({ isOn: false, settings: { testedAt: 2_000, speed: { reads: 100, writes: 10 } } });
    expect(widen.passed(id, null, true)).toMatchObject({ isOn: true, settings: { speed: null } });
  });

  it('has a name and a colour of its own, and there are never too many', () => {
    const { id } = add('Study');
    expect(() => add('study')).toThrow('Another linked AI already has this name.');
    expect(() => add('Claude')).toThrow('This name already means somebody else.');
    const others = Array.from({ length: MAX_LINKED - 1 }, (_, n) => add(`Other ${n}`));
    expect(new Set([1, ...others.slice(0, 2).map(({ colour }) => colour)]).size).toBe(3);
    expect(() => add('One more')).toThrow(`You can link ${MAX_LINKED} AIs. Remove one that you do not need any more.`);
    widen.remove(id);
    expect(add('One more').name).toBe('One more');
  });

  it('is still meant by its old short name, and nobody else gets that one', () => {
    const { id } = add('Study');
    expect(widen.change(id, { name: 'Kitchen' })).toMatchObject({ name: 'Kitchen', short: 'kitchen', letters: 'Ki', settings: { earlier: ['study'] } });
    expect(add('Study').short).toBe('study-2');
    expect(widen.change(id, { name: 'KITCHEN' })).toMatchObject({ name: 'KITCHEN', short: 'kitchen', settings: { earlier: ['study'] } });
    expect(widen.nameProblem('kitchen', id)).toBeNull();
    expect(widen.nameProblem('kitchen')).toBe('Another linked AI already has this name.');
  });

  it('keeps everything that a change does not name', () => {
    const { id } = add('Study', { settings: { models: { fast: 'small:8b', deep: 'large:30b' }, context: 16_384, thinks: 'ollama' } });
    const before = store.get(id)!;
    now = 3_000;
    const after = widen.change(id, { settings: { context: 8_192 } })!;
    expect(after).toEqual({ ...before, updatedAt: 3_000, settings: { ...before.settings, context: 8_192 } });
    expect(widen.change(id, { byItself: false, address: 'http://127.0.0.1:11500' })).toMatchObject({ byItself: false, address: 'http://127.0.0.1:11500', placeName: 'Ollama' });
  });

  it('is asked again once it passed, whatever went wrong before', () => {
    const { id } = add('Study');
    const repo = new Repository(db);
    repo.upsertCircuitState({ provider: id, mode: 'linked', state: 'open_auth', cooldownUntilMs: null, resetsAtMs: null, consecutiveFailures: 3, lastErrorCode: null });
    expect(repo.getCircuitState(id)).toMatchObject({ state: 'open_auth' });
    widen.passed(id, null, true);
    expect(repo.getCircuitState(id)).toBeUndefined();
  });

  it('leaves its name behind when it is removed, but no address, and nothing changes it any more', () => {
    const { id } = add('Study');
    widen.passed(id, null, true);
    expect(widen.remove(id)).toBe(true);
    expect(store.get(id)).toMatchObject({ name: 'Study', address: null, isOn: false, byItself: false, removedAt: now });
    expect(widen.remove(id)).toBe(false);
    expect(widen.change(id, { name: 'Kitchen' })).toBeNull();
    expect(widen.passed(id, null, true)).toBeNull();
    expect(store.get(id)!.name).toBe('Study');
  });

  it('takes with it what only it was told, and nothing else', () => {
    const [memory, one, other] = [new MemoryStore(db), add('Study'), add('Kitchen')];
    for (const [i, agent] of [null, one.id, one.id, other.id, 'grok' as const].entries()) memory.save(`line-000${i}`, { text: `Sentence ${i}`, agent, basedOn: null });
    widen.passed(one.id, null, true);
    store.setOn(one.id, false);
    expect(memory.countOnlyFor(one.id)).toBe(2);
    widen.remove(one.id);
    expect(memory.lines().map(({ agent }) => agent)).toEqual([null, other.id, 'grok']);
  });

  it('leaves nothing behind when it never answered', () => {
    const { id } = add('Study');
    widen.remove(id);
    expect(store.get(id)).toBeNull();
    expect(add('Study').short).toBe('study');
  });
});
