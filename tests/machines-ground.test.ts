import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { assertNoMachine, assertNothingElseUsed, usedIn } from '../src/server/machines/apart.js';
import { nameFor } from '../src/server/machines/given.js';
import { createMachines } from '../src/server/machines/index.js';
import { Holder } from '../src/server/machines/holder.js';
import { madeDirOf, offersDelete, tidyMachines } from '../src/server/machines/keeper.js';
import { isElsewhere, lowerSetup, readSetup, writeSetup } from '../src/server/machines/setup.js';
import { cut } from '../src/server/machines/store.js';
import { isClosedOff, MACHINE_LIMITS, wallWords, whyClosed, type WallCheck } from '../src/shared/machines.js';
import { configOf, ground, later, setupOf, tempDir, type Ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';

/** What is written down about workspaces, whose they are, and what is tidied up. */

const DAY = 24 * 60 * 60_000;
const again = (g: Ground, o: { isOn?: boolean } = {}) =>
  writeSetup(g.db, g.config, { place: 'pretend', agents: ['claude'], size: SIZE, wall: null, ...o }, g.clock.now());

describe('the set-up', () => {
  it('is none in the beginning, and then no conversation can have a workspace', async () => {
    const g = ground({ isSetUp: false });
    const { id } = g.repo.createThread({ title: 'New' });
    const machines = createMachines({ ...g, publish: () => {} });
    machines.recover();
    expect(setupOf(g)).toBeNull();
    expect(machines.overview()).toEqual({ setup: null, machines: [], waits: [], bytes: 0 });
    expect(() => machines.switchOn(id, {})).toThrow('Set up a workspace on your Mac first: npm run workspaces');
    expect(machines.agentsFor(id)).toEqual([]);
    expect(await machines.switchOff(id)).toBeNull();
    expect(g.repo.getThread(id)!.machine).toBeUndefined();
    expect(fs.existsSync(g.config.paths.machinesDir) && fs.readdirSync(g.config.paths.machinesDir).filter((name) => !name.startsWith('.'))).toEqual([]);
    await machines.end();
  });

  it('is only changed downwards from the app, and never gets a linked AI', () => {
    const g = ground();
    writeSetup(g.db, g.config, { place: 'pretend', agents: ['claude', 'grok', 'own:abc' as never], size: SIZE, wall: null }, 5);
    expect(setupOf(g)).toMatchObject({ isOn: true, agents: ['claude', 'grok'] });
    lowerSetup(g.db, { withoutAgents: ['claude'] });
    lowerSetup(g.db, {});
    expect(setupOf(g)).toMatchObject({ isOn: true, agents: ['grok'] });
    lowerSetup(g.db, { isOn: false });
    expect(setupOf(g)).toMatchObject({ isOn: false, agents: ['grok'] });
  });

  it('counts only for the database that it was made for', () => {
    const g = ground();
    const { tag } = setupOf(g)!;
    const id = g.store.claim(g.thread('Mine'), tag, 1).id;

    // The same data under another name, as after `cp`, with the same folder of machines.
    const copyPath = path.join(g.root, 'copy.db');
    g.db.db.exec(`VACUUM INTO '${copyPath}'`);
    const copy = new DbClient(copyPath);
    later(() => copy.close());
    const config = { ...g.config, paths: { ...g.config.paths, dbPath: copyPath } };
    expect(readSetup(copy, config)).toBeNull();
    expect(isElsewhere(copy, config)).toBe(true);
    const own = writeSetup(copy, config, { place: 'pretend', agents: ['claude'], size: SIZE, wall: null }, 9);
    expect(own.tag).not.toBe(tag);
    expect(copy.all('SELECT id FROM machines')).toEqual([]);
    expect(setupOf(g)).toMatchObject({ tag });
    expect(g.store.get(id)).not.toBeNull();

    // Another Mac, or another folder.
    const moved = { ...g.config, paths: { ...g.config.paths, machinesDir: tempDir() } };
    expect(readSetup(g.db, moved)).toBeNull();
  });

  it('keeps its machines when it is set up again', () => {
    const g = ground();
    const { tag, setUpAt } = setupOf(g)!;
    const { id } = g.store.claim(g.thread('Mine'), tag, 1);
    g.clock.at += DAY;
    expect(again(g)).toMatchObject({ tag, setUpAt, agents: ['claude'] });
    expect(g.store.get(id)).not.toBeNull();
  });

  it('of the pretend kind counts only where every answer is made up', () => {
    const g = ground();
    expect(readSetup(g.db, { ...g.config, pretendMachines: false })).toBeNull();
    const env = { AI_COLLAB_PRETEND_WORKSPACES: 'true', AI_COLLAB_DATA_DIR: g.root };
    expect(() => configOf(g.root)).not.toThrow();
    return import('../src/server/config.js').then(({ loadConfig }) =>
      expect(() => loadConfig(env, { envFilePath: null, baseEnv: {} })).toThrow(/AI_COLLAB_PRETEND_WORKSPACES/));
  });
});

describe('the wall', () => {
  const wall = (o: Partial<WallCheck> & { lines: WallCheck['lines'] }): WallCheck => ({ at: 1, checkedFor: 'home', ...o });
  const online: WallCheck['lines'] = [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }];
  it('is closed only when somebody has looked and nothing but the internet was open', () => {
    expect(isClosedOff(null)).toBe(false);
    expect(isClosedOff(wall({ lines: [] }))).toBe(false);
    expect(isClosedOff(wall({ lines: [{ to: 'internet', found: 'open' }, { to: 'home_network', found: 'not_tried' }] }))).toBe(false);
    expect(isClosedOff(wall({ lines: [...online, { to: 'home_network', found: 'closed' }] }))).toBe(true);
    expect(isClosedOff(wall({ lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'open' }] }))).toBe(false);
    expect(isClosedOff(wall({ lines: [...online, { to: 'own_address', found: 'open' }] }))).toBe(false);
    expect(isClosedOff(wall({ yesTo: ['home'], lines: [...online, { to: 'own_address', found: 'open', sign: 'home' }] }))).toBe(true);
    expect(isClosedOff(wall({ yesTo: ['home'], lines: [...online, { to: 'home_network', found: 'open', sign: 'home' }] }))).toBe(false);
  });
});

describe('a look at the wall', () => {
  /** With a real place, as far as the app can tell. */
  async function real(checked: () => WallCheck['lines']) {
    const g = ground();
    const config = { ...g.config, pretendMachines: false };
    writeSetup(g.db, config, { place: 'vm', agents: ['claude'], size: SIZE, wall: null }, 1);
    g.place.kind = 'vm';
    const onMeanwhile: string[][] = [];
    g.place.checkWall = async () => (onMeanwhile.push(await g.areOn()), { at: g.clock.now(), checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, ...checked()] });
    const machines = createMachines({ ...g, config, publish: () => {} });
    later(() => machines.end());
    const threadId = g.thread('One');
    const { id } = g.store.claim(threadId, setupOf({ ...g, config })!.tag, 1);
    return { g, machines, id, threadId, onMeanwhile };
  }

  it('comes before anything real is switched on, and an open way keeps all of them closed', async () => {
    let found: 'open' | 'closed' = 'open';
    const { g, machines, id, onMeanwhile } = await real(() => [{ to: 'this_mac', found }]);
    const words = 'The workspace stays closed until you have looked at it on your Mac: npm run workspaces';
    await expect(machines.wake(id)).rejects.toThrow(words);
    await machines.check();
    await expect(machines.wake(id)).rejects.toThrow(words);
    expect(g.place.asked).toEqual([]);
    found = 'closed';
    expect((await machines.check()).setup).toMatchObject({ wall: { lines: [{ to: 'internet' }, { to: 'this_mac', found: 'closed' }] } });
    await machines.wake(id);
    expect(await g.areOn()).toHaveLength(1);
    // Nothing else is awake while the app looks again.
    await machines.check();
    expect(onMeanwhile).toEqual([[], [], []]);
  });

  it('does not come in the middle of an answer', async () => {
    const { machines, threadId } = await real(() => [{ to: 'this_mac', found: 'closed' }]);
    await machines.check();
    const turn = await machines.openTurn({ threadId, runId: 'r', messageId: 'm', agent: 'claude', signal: new AbortController().signal });
    await expect(machines.check()).rejects.toThrow('The workspace is in use. Try again when it is done.');
    await turn!.close();
  });

  it('says of a pretend one that nothing was tried', async () => {
    const g = ground();
    const machines = createMachines({ ...g, publish: () => {} });
    const { wall } = (await machines.check()).setup!;
    expect(wall!.lines.map(({ found }) => found)).toEqual(Array(8).fill('not_tried'));
    expect(isClosedOff(wall)).toBe(false);
    expect(wallWords(wall!.lines[0]!)).toBe('Not tried.');
    expect(whyClosed(wall)).toContain('Nobody has checked yet');
    await machines.end();
  });
});

describe('a workspace, and connections or a folder', () => {
  const access = (o: object) => ({ access: { web: false, projectId: null, projectName: null, changes: false, agents: {}, ...o } });
  const asked = (g: Ground, threadId: string, o: object) =>
    g.repo.createRun({ threadId, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'completed', configSnapshot: access(o) });

  it('never go together in the life of a conversation', () => {
    const g = ground();
    const [one, two, three] = ['One', 'Two', 'Three'].map((title) => g.repo.createThread({ title }).id) as [string, string, string];
    asked(g, one, { connections: [{ id: 'c', name: 'Notes' }] });
    asked(g, two, { projectId: 'p', projectName: 'shop' });
    asked(g, three, { machine: { knowsYou: false } });
    expect(() => assertNothingElseUsed(g.db, one)).toThrow('This conversation has used Notes, and that could leave from there.');
    expect(() => assertNothingElseUsed(g.db, two)).toThrow('This conversation has used shop, and that could leave from there.');
    expect(() => assertNothingElseUsed(g.db, three)).not.toThrow();
    expect(usedIn(g.db, three)).toEqual({ machine: true, other: null });
    const off = { isOn: false, knowsYou: false };
    expect(() => assertNoMachine(g.db, { id: three, machine: off })).toThrow('Not together with the workspace.');
    expect(() => assertNoMachine(g.db, { id: one, machine: off })).not.toThrow();
    expect(() => assertNoMachine(g.db, { id: one, machine: { ...off, isOn: true } })).toThrow('Not together with the workspace.');
    expect(() => assertNoMachine(g.db, { id: three })).not.toThrow();
  });

  it('are not chosen any more once it is on, also what was only chosen', () => {
    const g = ground();
    const project = g.repo.createProject({ name: 'shop', path: tempDir() });
    const { id } = g.repo.createThread({ title: 'One', workspaceId: project.id });
    g.store.switchThread(id, { isOn: true, knowsYou: false });
    expect(g.repo.getThread(id)).toMatchObject({ workspaceId: null, changeFiles: false, machine: { isOn: true } });
  });
});

describe('what is written down', () => {
  it('ends a step once, and keeps the end of what came out', () => {
    const g = ground();
    const threadId = g.thread('One');
    const { id: machineId } = g.store.claim(threadId, 'tag', 1);
    const of = { machineId, threadId, runId: 'r', messageId: 'm', agent: 'claude' as const, tool: 'workspace_run' as const };
    const { id } = g.store.startStep({ ...of, why: 'x'.repeat(200), command: 'é'.repeat(5_000) }, 1);
    const step = g.store.endStep(id, { state: 'done', exitCode: 0, tail: `begin ${'ü'.repeat(4_000)} end` }, 2)!;
    expect(step.why).toHaveLength(MACHINE_LIMITS.whyChars);
    expect(Buffer.byteLength(step.command)).toBe(MACHINE_LIMITS.stepTailBytes);
    expect(step.tail).toMatch(/^ü+ end$/);
    expect(g.store.endStep(id, { state: 'failed' }, 3)).toBeNull();
    expect(g.store.step(id)).toMatchObject({ state: 'done', endedAt: 2 });
    const open = g.store.startStep({ ...of, why: '', command: 'sleep' }, 4);
    expect(g.store.leaveSteps('another', 'unknown', 5)).toEqual([]);
    expect(g.store.leaveSteps(null, 'unknown', 5)).toMatchObject([{ id: open.id, state: 'unknown' }]);
    expect(g.store.forgetOldSteps(1 + 91 * DAY)).toBe(2);
  });

  it('cuts no character in half', () => {
    expect(cut('aé', 2, 'start')).toBe('a');
    expect(cut('éa', 2, 'end')).toBe('a');
    expect(cut('abc', 3, 'end')).toBe('abc');
  });

  it('gives a file from outside a name that is one part of a path', () => {
    expect(nameFor('../../etc/passwd')).toBe('passwd');
    expect(nameFor('C:\\temp\\list.xlsx')).toBe('list.xlsx');
    expect(nameFor('..')).toBe('file');
    expect(nameFor('.bashrc')).toBe('bashrc');
    expect(nameFor('a\u202egpj.exe\n')).toBe('a_gpj.exe_');
    expect(nameFor(`${'x'.repeat(300)}.pdf`)).toMatch(/^x{116}\.pdf$/);
  });

  it('goes with the conversation', () => {
    const g = ground();
    const threadId = g.thread('One');
    const { id: machineId } = g.store.claim(threadId, 'tag', 1);
    const of = { machineId, threadId, runId: 'r', messageId: 'm', agent: 'claude' as const };
    g.store.startStep({ ...of, tool: 'workspace_run', why: '', command: 'ls' }, 1);
    g.store.answerBegins(of, 1);
    g.store.addMade({ ...of, name: 'a.pdf', bytes: 1, digest: null, stored: null }, 1);
    g.store.addGiven({ id: 'g_1', threadId, name: 'b', bytes: 1 }, 1);
    g.repo.deleteThread(threadId);
    for (const table of ['machine_steps', 'machine_answers', 'made_files', 'given_files']) expect(g.db.all(`SELECT * FROM ${table}`)).toEqual([]);
    // The machine itself is still there, and has to go first.
    expect(g.store.list()).toMatchObject([{ id: machineId, threadId: null }]);
  });
});

describe('what is tidied up at the start of the app', () => {
  /** Two machines that belong to somebody, two that belong to nobody any more, and those of others. */
  async function left(g: Ground) {
    const { tag } = setupOf(g)!;
    const make = async (title: string) => {
      const threadId = g.thread(title);
      const { id } = g.store.claim(threadId, tag, 1);
      const ref = await g.place.make({ id, size: SIZE });
      g.store.made(id, ref, SIZE, 1);
      return { threadId, id, ref };
    };
    const [kept, gone, orphan] = [await make('Kept'), await make('Gone'), await make('Orphan')];
    await g.place.wake(kept.ref);
    g.db.run('DELETE FROM machines WHERE id = ?', orphan.id);
    g.repo.deleteThread(gone.threadId);
    const others = await g.place.make({ id: 'ffffffff-of-another', size: SIZE });
    await g.place.wake(others);
    later(() => g.place.off(others));
    return { kept, gone, orphan, others };
  }
  const tidy = (g: Ground) => tidyMachines({ place: g.place, store: g.store, setup: setupOf(g)!, logger: g.logger });

  it('is what nobody remembers and what belonged to a deleted conversation, and nothing of others', async () => {
    const g = ground();
    const { kept, others } = await left(g);
    await tidy(g);
    expect((await g.place.list()).map(({ ref }) => ref).sort()).toEqual([kept.ref, others].sort());
    expect(await g.areOn()).toEqual([others]);
    expect(g.store.list()).toMatchObject([{ id: kept.id, ref: kept.ref }]);
    expect(g.store.get(kept.id)!.bytes).toBeGreaterThan(0);
  });

  it('is not what nobody remembers as long as workspaces are switched off', async () => {
    const g = ground();
    const { kept, orphan, others } = await left(g);
    await g.place.wake(orphan.ref);
    lowerSetup(g.db, { isOn: false });
    await tidy(g);
    expect((await g.place.list()).map(({ ref }) => ref).sort()).toEqual([kept.ref, orphan.ref, others].sort());
    expect(await g.areOn()).toEqual([others]);
  });

  it('gives a conversation a new one when its own is gone', async () => {
    const g = ground();
    const { kept } = await left(g);
    await g.place.remove(kept.ref);
    g.store.answerBegins({ machineId: kept.id, threadId: kept.threadId, runId: 'r', messageId: 'm', agent: 'claude' }, 1);
    await tidy(g);
    expect(g.store.get(kept.id)).toMatchObject({ ref: null, bytes: 0 });
    // The next answer is told that everything is gone, and not that there never was anything.
    const holder = new Holder({ ...g, setup: () => setupOf(g), freeBytes: () => g.freeBytes(), changed: () => {}, wentOff: () => {} });
    const hold = await holder.take({ threadId: kept.threadId, runId: 'r2', messageId: 'm2', agent: 'claude' }, new AbortController().signal);
    expect((await hold.wake()).found).toBe('lost');
    await holder.end();
  });

  it('comes before anything is switched on', async () => {
    const g = ground();
    const { orphan, kept } = await left(g);
    const machines = createMachines({ ...g, publish: () => {} });
    const { id } = g.store.startStep({ machineId: kept.id, threadId: kept.threadId, runId: 'r', messageId: 'm', agent: 'claude', tool: 'workspace_run', why: '', command: 'ls' }, 1);
    machines.recover();
    expect(g.store.step(id)).toMatchObject({ state: 'unknown' });
    await machines.wake(kept.id);
    expect(g.place.asked.lastIndexOf('remove')).toBeLessThan(g.place.asked.lastIndexOf('line'));
    expect(await g.areOn()).toContain(kept.ref);
    expect((await g.place.list()).some(({ ref }) => ref === orphan.ref)).toBe(false);
    await machines.end();
  });

  it('is also the folder of finished files of a conversation that is gone, and what was chosen and never sent', async () => {
    const g = ground();
    const threadId = g.thread('Kept');
    const { madeDir } = g.config.paths;
    const machines = createMachines({ ...g, publish: () => {} });
    async function* pieces() {
      yield Buffer.from('one');
    }
    const [{ file: unsent }, { file: sent }] = [await machines.give(threadId, 'a.txt', pieces()), await machines.give(threadId, 'b.txt', pieces())];
    const message = g.repo.createMessage({ threadId, role: 'user', kind: 'prompt', content: 'Look' });
    machines.sendGiven(threadId, message.id, [sent.id]);
    fs.mkdirSync(madeDirOf(madeDir, 'gone'), { recursive: true });
    machines.recover();
    expect(fs.readdirSync(madeDir)).toEqual([threadId]);
    machines.tidy();
    expect(machines.givenIn(threadId)).toHaveLength(2);
    g.clock.at += DAY + 1;
    machines.tidy();
    expect(machines.givenIn(threadId)).toMatchObject([{ id: sent.id, messageId: message.id }]);
    await expect.poll(() => fs.readdirSync(madeDirOf(madeDir, threadId))).toEqual([sent.id]);
    expect(unsent.id).not.toBe(sent.id);
    await machines.end();
  });

  it('is offered to the owner after thirty days, and never done by itself', () => {
    expect(offersDelete({ ref: 'r', usedAt: 0 }, 30 * DAY - 1)).toBe(false);
    expect(offersDelete({ ref: 'r', usedAt: 0 }, 30 * DAY)).toBe(true);
    expect(offersDelete({ ref: null, usedAt: 0 }, 60 * DAY)).toBe(false);
  });
});
