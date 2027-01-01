import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeStore } from '../src/server/changes/store.js';
import { FileChanges } from '../src/server/changes/service.js';
import { MachineLine } from '../src/server/machines/line.js';
import { ProjectRows } from '../src/server/machines/project/rows.js';
import type { MachineNews } from '../src/shared/machines.js';
import { run } from './machines-engine.js';
import { write, holds } from './project-ground.js';
import { closeApps, ShopApp } from './project-whole-way.js';
import { backUp, restore } from './restore-harness.js';
import { Phone } from './signed-in-phone.js';

/**
 * A project on its whole way through a workspace: in after a yes, changed there, back onto the card, and out again. The server,
 * the copy, the card and the pretend workspace are the real ones, and mock agents run the commands of each question.
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await closeApps();
});

/** Made up, and in pieces so that nobody takes it for one. */
const KEY = ['sk', 'ant', 'api03', 'Zq7'.repeat(8)].join('-');
const SHOP = {
  'package.json': '{ "name": "shop", "type": "module" }\n',
  'cart.test.js': "import test from 'node:test';\ntest('the cart', () => {});\n",
  'src/cart.js': 'export const cart = [];\n',
  'src/price.js': 'export const price = 1;\n',
  'README.md': 'A shop.\n',
};
const NOT_IN = { '.env': `KEY=${KEY}\n`, 'keys.js': `export const key = '${KEY}';\n`, 'node_modules/left/index.js': 'x\n' };
/** Everything ends right before, or right after, the first call for which `isIt` is true. What the app goes on to do counts for nothing. */
function endAt<T extends object, K extends keyof T & string>(app: ShopApp, of: T, name: K, o: { isAfter?: boolean; isIt?(...args: string[]): boolean } = {}): void {
  const real = of[name] as (...args: unknown[]) => unknown;
  let isOver = false;
  const now = (args: unknown[]): boolean => !isOver && (o.isIt?.(...(args as string[])) ?? true);
  vi.spyOn(of as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: T, ...args: unknown[]) {
    const isNow = now(args);
    if (isNow) isOver = true;
    if (isNow && !o.isAfter) app.freeze();
    const result = real.apply(this, args);
    if (!isNow || !o.isAfter) return result;
    return Promise.resolve(result).then((value) => {
      app.freeze();
      return value;
    });
  });
}
const change = (name: string, text: string): string => run(`printf '${text}\\n' > shop/${name}`, 'Changing it');

describe('the way of a project', { timeout: 120_000 }, () => {
  it('goes in after a yes for exactly that folder, and only what may go in', async () => {
    const app = await ShopApp.start({ ...SHOP, ...NOT_IN, 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]) });
    const other = app.t.server.repo.createProject({ name: 'blog', path: app.t.projectDir }).id;
    const offer = await app.look();
    expect(offer).toMatchObject({ name: 'shop', files: 5, media: { files: 1 } });
    expect(offer.leftOut.counts).toMatchObject({ secret_name: 1, secret_text: 1, tool_folder: 1 });
    expect(offer.without).toEqual(['antigravity', 'codex'].filter((agent) => offer.without.includes(agent as never)));

    // What was signed for one of them counts for nothing else, and only once.
    const phone = await app.onPhone();
    const second = await app.t.withMachine('Another one');
    const say = (thread: string, choice: object, challenge = offer.challenges!.text) =>
      phone.ask(`/api/threads/${thread}/project`, 'POST', { project: app.projectId, media: false, suggests: true, ...choice, proof: phone.device.says(challenge) });
    expect((await say(app.threadId, { media: true })).status).toBe(409);
    expect((await say(app.threadId, { project: other })).status).toBe(409);
    expect((await say(second, {})).status).toBe(409);
    expect(app.here()).toBeUndefined();
    const stranger = await new Phone(app.t, 'Another phone').setUp();
    expect((await stranger.ask(`/api/threads/${app.threadId}/project`, 'POST', {
      project: app.projectId, media: false, suggests: true, proof: stranger.device.says(offer.challenges!.text),
    })).status).toBe(409);
    expect((await app.t.api(`/api/threads/${app.threadId}/project`, 'POST', { project: app.projectId, media: false, suggests: true })).status).toBe(400);
    const { challenges } = await app.look();
    const proof = phone.device.says(challenges!.text);
    const send = () => phone.ask(`/api/threads/${app.threadId}/project`, 'POST', { project: app.projectId, media: false, suggests: true, proof });
    expect((await send()).status).toBe(200);
    expect(app.told().project).toMatchObject({ state: 'wanted', name: 'shop' });
    expect((await send()).status).not.toBe(200);
    // Nothing is there before the next question.
    expect(app.t.areThere()).toEqual([]);

    const { status, notices, told, detail } = await app.ask(run('ls -A shop'));
    expect(status).toBe('completed');
    expect(notices).toEqual(['In: 5 files of “shop”. Left out: 2 that may hold passwords or keys, `node_modules`, 1 that is not text.']);
    expect(detail?.project).toEqual({ name: 'shop', files: 5, notes: notices });
    expect(app.copy()).toEqual(SHOP);
    expect(holds(app.t.home, KEY)).toBe(false);
    expect(holds(app.bases(), KEY)).toBe(false);
    expect(told).toContain("A copy of the person's project is in");
    expect(told).not.toContain(app.mac());
    expect(app.told().project).toMatchObject({ state: 'in', isUnseen: false, putIn: { files: 5 } });
    expect(await app.sets()).toEqual([]);
    expect(app.onMac()).toMatchObject(SHOP);
  });

  it('comes back onto the card, and nothing is on the Mac before it is applied', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run(`cd shop && printf 'export const price = 2;\\n' > src/price.js && echo new > new.txt && rm README.md && node --test`));
    expect(await app.waiting()).toEqual(['README.md', 'new.txt', 'src/price.js']);
    expect((await app.card())!.workspace?.tried).toMatchObject({ isAfter: false });
    expect(app.onMac()).toEqual(SHOP);
    // A test after the last change, by itself, is one whose end is known.
    await app.ask(run('cd shop && node --test'));
    expect((await app.card())!.workspace?.tried).toMatchObject({ command: 'cd shop && node --test', end: 'well', isAfter: true, others: 0 });

    const before = app.told().project;
    expect(before?.look).toBeUndefined();
    const { status } = await app.apply('src/price.js', 'README.md');
    expect(status).toBe(200);
    const { 'README.md': _gone, ...rest } = SHOP;
    expect(app.onMac()).toEqual({ ...rest, 'src/price.js': 'export const price = 2;\n' });
    // What was left out is still in the workspace, and every open screen knows it at once.
    expect(app.told().project?.look).toMatchObject({ notTaken: 1 });

    const next = await app.ask(run('cat shop/src/price.js'));
    expect(next.content).toContain('price = 2');
    expect(next.told).toContain('Applied on their Mac since the last answer: README.md, src/price.js');
    expect(next.told).toContain('Not taken by the person, still changed here: 1 new file');
    expect(await app.card()).toBeUndefined();
    expect(app.told().project?.isUnseen).toBe(false);

    // Only after a tap it is shown once more.
    expect(await app.change({ again: true })).toBe(200);
    expect((await app.find()).body).toEqual({ isNew: true });
    expect(await app.waiting()).toEqual(['new.txt']);
    expect(await app.throwAway()).toBe(200);
    expect(app.told().project?.look).toMatchObject({ notTaken: 1 });
    // Another version of it is another suggestion.
    await app.ask(change('new.txt', 'newer'));
    expect(await app.waiting()).toEqual(['new.txt']);
    expect(app.told().project).not.toHaveProperty('look');
  });

  it('gets what changed on the Mac only after a tap, and never over the work of an AI', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/cart.js', 'by the AI'));
    write(app.mac(), { 'src/price.js': 'dear\n', 'src/tax.js': 'tax\n', 'src/cart.js': 'by the owner\n' });
    fs.rmSync(app.mac('README.md'));

    const older = await app.ask(run('ls shop'));
    expect(older.notices).toEqual(['The answer works with the older copy. 4 files changed on your Mac since then.']);
    expect(older.told).toContain('Changed on their Mac and not brought in: README.md, src/cart.js, src/price.js and 1 new file');
    expect(app.copy()['src/price.js']).toBe(SHOP['src/price.js']);
    expect(app.told().project?.onMac).toEqual({ changed: 3, both: ['src/cart.js'] });

    expect(await app.change({ bring: true })).toBe(200);
    const came = await app.ask(run('ls shop'));
    expect(came.notices).toEqual([
      'Brought in from your Mac: `src/price.js`, `src/tax.js`. Deleted: `README.md`.', 'The answer works with the older copy. 1 file changed on your Mac since then.',
    ]);
    const { 'README.md': _gone, ...rest } = SHOP;
    expect(app.copy()).toEqual({ ...rest, 'src/price.js': 'dear\n', 'src/tax.js': 'tax\n', 'src/cart.js': 'by the AI\n' });
    expect(app.told().project).toMatchObject({ onMac: { changed: 0, both: ['src/cart.js'] } });
    expect(app.told().project).not.toHaveProperty('wish');
    expect(await app.waiting()).toEqual(['src/cart.js']);

    expect(await app.change({ over: ['src/cart.js'] })).toBe(200);
    const taken = await app.ask(run('cat shop/src/cart.js'));
    expect(taken.notices).toEqual(['Brought in from your Mac: `src/cart.js`.']);
    expect(taken.content).toContain('by the owner');
    // The change is not there any more, so nothing waits.
    expect(await app.card()).toBeUndefined();
    expect(app.told().project).not.toHaveProperty('onMac');
  });

  it('knows after an undo what is on the Mac, and what the owner did not take', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    const { id } = await app.apply();
    // The next answer goes on from there, so only what it changed itself is on the card.
    await app.ask(change('src/cart.js', 'full'));
    expect(await app.waiting()).toEqual(['src/cart.js']);

    expect(await app.undo(id)).toBe(200);
    expect(app.onMac()).toEqual(SHOP);
    expect(app.told().project?.look).toMatchObject({ notTaken: 1 });
    const next = await app.ask(run('cat shop/src/price.js'));
    expect(next.content).toContain('two');
    expect(next.notices).toEqual([]);
    expect(next.told).toContain('Not taken by the person, still changed here: src/price.js');
    expect(await app.waiting()).toEqual(['src/cart.js']);

    // On top of what was undone: the change is against what is on the Mac now.
    await app.ask(run('printf "three\\n" >> shop/src/price.js'));
    expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
    expect(app.told().project).not.toHaveProperty('look');
    await app.apply();
    expect(app.onMac()).toEqual({ ...SHOP, 'src/cart.js': 'full\n', 'src/price.js': 'two\nthree\n' });
  });

  it('knows what an undo means for a file that was changed again since', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    const { id } = await app.apply();
    await app.ask(change('src/price.js', 'three'));
    expect((await app.file('src/price.js'))?.kind).toBe('changed');
    expect(await app.undo(id)).toBe(200);
    expect(app.onMac()).toEqual(SHOP);
    await app.ask(run('ls shop'));
    expect(await app.waiting()).toEqual(['src/price.js']);
    await app.apply();
    expect(app.onMac()['src/price.js']).toBe('three\n');
    await app.ask(run('ls shop'));
    expect(await app.card()).toBeUndefined();
    expect(app.told().project).not.toHaveProperty('look');
    expect(app.told().project).not.toHaveProperty('onMac');
  });

  it('is taken out, and nothing of it is left there or on the Mac beside the folder itself', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    expect(fs.readdirSync(app.bases())).toEqual([app.threadId]);
    expect(await app.takeOut()).toBe(200);
    expect(app.told().project).toMatchObject({ state: 'out' });
    expect(fs.readdirSync(app.bases())).toEqual([]);
    // What is on the card is of the owner, and can still be applied.
    expect(await app.waiting()).toEqual(['src/price.js']);
    const next = await app.ask(run('ls -A'));
    expect(next.content).not.toContain('shop');
    expect(next.told).not.toContain("the person's project");
    expect(next.detail).not.toHaveProperty('project');
    expect(app.names()).toEqual(['from-you', 'results']);
    await app.apply();
    expect(app.onMac()['src/price.js']).toBe('two\n');
    // Without another yes it never goes in again.
    expect(await app.change({ putAgain: true })).toBe(409);
    expect((await app.ask(run('ls -A'))).notices).toEqual([]);
    expect(await app.choose()).toBe(200);
    await app.ask(run('ls'));
    expect(app.copy()).toEqual({ ...SHOP, 'src/price.js': 'two\n' });
  });
});

describe('while it is used', { timeout: 120_000 }, () => {
  it('nothing is applied under an answer, and the screens hear what goes in and what came back', async () => {
    const app = await ShopApp.start(SHOP);
    const { repo } = app.t.server;
    repo.upsertPushSubscription({ sessionId: (await app.onPhone()).sessionId, endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a' });
    await app.choose();
    const first = await app.ask(change('src/price.js', 'two'));
    const why = repo.getEventsAfter(app.threadId, 0, 10_000).flatMap(({ type, payload }) =>
      type === 'machine.updated' ? [(payload as unknown as MachineNews).machine?.work?.why] : []);
    expect(why).toContain('Putting in a copy of “shop”');
    await app.t.waitFor(() => app.t.pushes[0], 'the push message');
    expect(app.t.pushes[0]!.body).toBe('Claude has answered. 1 file is waiting for you.');
    // It stands at the answer, like everything else that the answer did.
    expect(JSON.stringify(repo.getMessage(first.messageId)!.activity)).toContain('src/price.js');

    const id = await app.begin(run('echo here > shop/here.txt; sleep 3'));
    await app.t.waitFor(() => fs.existsSync(app.inside('here.txt')), 'the command');
    const { id: set, files } = (await app.card())!;
    await app.t.api(`/api/changes/${set}/file`, 'POST', { path: 'src/price.js', digest: files[0]!.digest, keep: true });
    expect((await app.t.api(`/api/changes/${set}/apply`, 'POST', { files: [{ path: 'src/price.js', digest: files[0]!.digest }] })).status).toBe(409);
    expect(app.onMac()).toEqual(SHOP);
    expect((await app.find()).status).toBe(409);
    await app.answered(id);
    expect(await app.waiting()).toEqual(['here.txt', 'src/price.js']);
    await app.apply();
    expect(app.onMac()).toEqual(app.copy());
  });

  it('what a stopped answer did waits for a look, and nothing is fetched by itself', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const id = await app.begin(run('echo here > shop/here.txt; sleep 30'));
    await app.t.waitFor(() => app.here()?.inside && fs.existsSync(app.inside('here.txt')), 'the command');
    expect((await app.t.api(`/api/runs/${id}/stop`, 'POST', {})).status).toBe(200);
    await app.answered(id);
    await app.t.server.machines.settled();
    expect(app.told().project).toMatchObject({ state: 'in', isUnseen: true });
    expect(await app.card()).toBeUndefined();
    expect((await app.find()).body).toEqual({ isNew: true });
    expect(await app.waiting()).toEqual(['here.txt']);
    expect(app.told()).toMatchObject({ project: { isUnseen: false }, machine: { state: 'awake' } });
    expect((await app.find()).body).toEqual({ isNew: false });
  });

  it('finds nothing new only where it could compare', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('ls'));
    // The disk is not there for a while.
    fs.renameSync(app.mac(), `${app.mac()}-away`);
    await app.ask(run('echo here > shop/here.txt'));
    expect(app.told().project?.isUnseen).toBe(true);
    const { status, body } = await app.find();
    expect([status, JSON.stringify(body)]).toEqual([409, expect.stringContaining('“shop” was not found on your Mac. It may have been moved, or its disk is not connected.')]);
    fs.renameSync(`${app.mac()}-away`, app.mac());
    expect((await app.find()).body).toEqual({ isNew: true });
    expect(await app.waiting()).toEqual(['here.txt']);
  });

  it('it is taken out under an answer, which ends with that', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const id = await app.begin(run('echo here > shop/here.txt; sleep 30'));
    await app.t.waitFor(() => app.here()?.inside && fs.existsSync(app.inside('here.txt')), 'the command');
    expect(await app.takeOut()).toBe(200);
    expect(await app.answered(id)).toMatchObject({ status: 'failed', problem: 'You took “shop” out of the workspace.' });
    const next = await app.ask(run('ls -A'));
    expect(next.content).not.toContain('shop');
    expect(await app.card()).toBeUndefined();
    expect(app.onMac()).toEqual(SHOP);
  });

  it('a Relay has it for every step, each on top of the one before', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const { id } = await app.t.start(app.threadId, 'relay', {
      relayConfig: [{ agentId: 'claude', role: 'Writes' }, { agentId: 'grok', role: 'Checks' }], content: run('echo more >> shop/src/price.js; cat shop/src/price.js'),
    });
    expect((await app.t.finish(id)).status).toBe('completed');
    expect(app.t.notices(id)).toEqual(['In: 5 files of “shop”.']);
    expect(app.copy()['src/price.js']).toBe(`${SHOP['src/price.js']}more\nmore\n`);
    expect((await app.file('src/price.js'))?.by.map(({ agent }) => agent)).toEqual(['claude', 'grok']);
  });
});

describe('a yes for what is there already', { timeout: 120_000 }, () => {
  it('ends no answer, and what is only in the copy stays', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { changes: false });
    const other = await new Phone(app.t, 'The other phone').setUp();
    const route = `/api/threads/${app.threadId}/project`;
    // It was asked before the first yes, and a little later once more.
    const asked = async () => (await other.ask<{ challenges: { text: string; media: string } }>(`${route}/look?project=${app.projectId}`)).body.challenges;
    const say = async (o: { media?: boolean; suggests?: boolean } = {}) => {
      const challenges = await asked();
      const proof = other.device.says(o.media ? challenges.media : challenges.text);
      return (await other.ask(route, 'POST', { project: app.projectId, media: false, suggests: false, ...o, proof })).status;
    };
    await app.choose();
    // Before it goes in, and while it does.
    expect(await say()).toBe(200);
    await app.ask(run('echo by grok > shop/only-there.js'), 'grok');
    const before = app.told().project;
    expect(before?.look?.held).toEqual([{ agent: 'grok', files: 1, why: 'agent' }]);

    const id = await app.begin(run('echo here > shop/here.txt; sleep 2; ls shop'));
    await app.t.waitFor(() => fs.existsSync(app.inside('here.txt')), 'the command');
    expect(await say()).toBe(200);
    // Pictures as well would be another copy, and for that this one has to be taken out first.
    expect(await say({ media: true })).toBe(409);
    expect(await app.answered(id)).toMatchObject({ status: 'completed', problem: null });
    expect(app.here()).toMatchObject({ state: 'in', suggests: true, putIn: before!.putIn });
    await app.ask(run('ls'));
    expect(app.copy()).toMatchObject({ 'only-there.js': 'by grok\n', 'here.txt': 'here\n' });
    expect(await app.waiting()).toEqual(['here.txt']);
  });

  it('comes while the copy goes in, and that goes on', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const real = MachineLine.prototype.fill;
    let again = 0;
    vi.spyOn(MachineLine.prototype, 'fill').mockImplementation(async function (this: MachineLine, ...args) {
      if (!again) again = await app.choose({ suggests: false });
      return real.apply(this, args);
    });
    expect(await app.ask(run('ls shop'))).toMatchObject({ status: 'completed', problem: null });
    expect(again).toBe(200);
    expect(app.here()).toMatchObject({ state: 'in', suggests: true });
  });
});

describe('one folder in two conversations', { timeout: 120_000 }, () => {
  it('has a copy, a yes and a card in each, and what is applied in one is news from the Mac in the other', async () => {
    const app = await ShopApp.start(SHOP);
    const first = app.threadId;
    const second = await app.t.withMachine('The other one');
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    app.threadId = second;
    expect(app.here()).toBeUndefined();
    expect((await app.ask(run('ls -A'))).content).not.toContain('shop');
    await app.choose();
    await app.ask(change('src/cart.js', 'by the second'));
    expect(await app.waiting()).toEqual(['src/cart.js']);

    app.threadId = first;
    expect(await app.waiting()).toEqual(['src/price.js']);
    expect((await app.apply()).status).toBe(200);
    app.threadId = second;
    expect(app.copy()['src/price.js']).toBe(SHOP['src/price.js']);
    await app.ask(run('ls'));
    expect(app.told().project?.onMac).toEqual({ changed: 1, both: [] });
    await app.change({ bring: true });
    await app.ask(run('ls'));
    expect(app.copy()['src/price.js']).toBe('two\n');
    expect(await app.waiting()).toEqual(['src/cart.js']);
    await app.apply();
    expect(app.onMac()).toEqual({ ...SHOP, 'src/price.js': 'two\n', 'src/cart.js': 'by the second\n' });

    // The one goes out, and the other one stays.
    app.threadId = first;
    await app.takeOut();
    await app.ask(run('ls'));
    expect(app.names()).not.toContain('shop');
    app.threadId = second;
    expect(app.here()?.state).toBe('in');
    expect(app.copy()).toEqual(app.onMac());
  });
});

describe('who works with it', { timeout: 120_000 }, () => {
  it('is nobody who may not read files, until the workspace is a new one', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { files: false });
    await app.choose();
    const kept = await app.ask(run('ls -A'), 'grok');
    expect(kept.status).toBe('completed');
    expect(kept.notices).toEqual(['Grok answers without the workspace. “shop” is in it, and you have not let Grok read files.']);
    expect(kept.detail).toBeNull();
    expect(app.t.areThere()).toEqual([]);
    // It is still there when somebody reads the answer later.
    expect(app.t.server.repo.getRun(kept.runId)!.configSnapshot.withoutMachine).toEqual({ grok: kept.notices[0] });

    await app.ask(change('src/price.js', 'two'));
    expect(await app.takeOut()).toBe(200);
    // Nobody can say what was copied to somewhere else in there.
    expect((await app.ask(run('ls -A'), 'grok')).notices).toEqual([
      'Grok answers without the workspace. “shop” was in it, and you have not let Grok read files. Start fresh lets it in.',
    ]);
    expect((await app.t.api(`/api/machines/${app.t.store.ofThread(app.threadId)!.id}/fresh`, 'POST', {})).status).toBe(200);
    const last = await app.ask(run('ls -A'), 'grok');
    expect(last.notices).toEqual([]);
    expect(last.content).not.toContain('shop');
  });

  it('is nobody who lost the right to files just before, and it is said at the answer until it is asked again with it', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const { id } = await app.t.start(app.threadId, 'relay', {
      relayConfig: [{ agentId: 'claude', role: 'Writes' }, { agentId: 'grok', role: 'Checks' }], content: run('[ -e shop/here.txt ] || { echo here > shop/here.txt; sleep 2; }'),
    });
    const without = () => app.t.server.repo.getRun(id)!.configSnapshot.withoutMachine;
    await app.t.waitFor(() => app.here()?.inside && fs.existsSync(app.inside('here.txt')), 'the first step');
    app.allow('grok', { files: false });
    expect(without()).toBeUndefined();
    await app.t.finish(id);
    const words = 'Grok answers without the workspace. “shop” is in it, and you have not let Grok read files.';
    expect(app.t.notices(id)).toContain(words);
    expect(without()).toEqual({ grok: words });
    app.allow('grok', { files: true });
    await app.t.retry(app.t.messages(id, 'relay_step').at(-1)!.id);
    expect(without()).toEqual({});
  });

  it('loses the workspace in the middle of an answer with the right to files', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const id = await app.begin(run('echo here > shop/here.txt; sleep 30'), 'grok');
    await app.t.waitFor(() => app.here()?.inside && fs.existsSync(app.inside('here.txt')), 'the command');
    app.allow('grok', { files: false });
    await app.t.api('/api/access/agents/grok', 'PATCH', { files: false });
    expect(await app.answered(id)).toMatchObject({ status: 'failed', problem: 'You took the workspace away. The files are still there.' });
    expect((await app.ask(run('ls'), 'claude')).status).toBe('completed');
    // What the other one did there is shown, as the work of that one.
    expect((await app.file('here.txt'))?.by.map(({ agent }) => agent)).toEqual(['grok']);
  });

  it('may suggest changes only with a right of its own, and what it did stays there', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { changes: false });
    await app.choose();
    const { told } = await app.ask(change('src/price.js', 'grok'), 'grok');
    expect(told).toContain('The person does not get what you change in this folder.');
    expect(await app.card()).toBeUndefined();
    expect(app.told().project?.look?.held).toEqual([{ agent: 'grok', files: 1, why: 'agent' }]);
    // Somebody else goes on with it, so it is still the work of both.
    await app.ask(run('echo more >> shop/src/price.js; echo mine > shop/mine.js'));
    expect(await app.waiting()).toEqual(['mine.js']);
    app.allow('grok', { changes: true });
    expect((await app.find()).body).toEqual({ isNew: true });
    expect(await app.waiting()).toEqual(['mine.js', 'src/price.js']);
    expect((await app.file('src/price.js'))?.by.map(({ agent }) => agent)).toEqual(['grok', 'claude']);
  });

  it.each<[string, 'relay' | 'parallel']>([
    ['the next step of a Relay', 'relay'], ['the next question', 'parallel'],
  ])('gets no name for what a program of another answer did, in %s', async (_which, mode) => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { changes: false });
    await app.choose();
    // The command of the first one ends at once, and what it started would go on for a while.
    const first = '(for i in $(seq 200); do echo x > shop/made$i.js; sleep 0.02; done) > /dev/null 2>&1 &';
    const second = 'a=$(ls shop | wc -l); sleep 0.5; [ $a = $(ls shop | wc -l) ] && echo stands still';
    let content = '';
    if (mode === 'relay') {
      const { id } = await app.t.start(app.threadId, 'relay', {
        relayConfig: [{ agentId: 'grok', role: 'Writes' }, { agentId: 'claude', role: 'Checks' }], content: run(`if [ -e was-here ]; then ${second}; else touch was-here; ${first} sleep 0.2; fi`),
      });
      expect((await app.t.finish(id)).status).toBe('completed');
      content = app.t.messages(id, 'relay_step').at(-1)!.content;
    } else {
      await app.ask(run(first), 'grok');
      ({ content } = await app.ask(run(second)));
    }
    expect(content).toContain('stands still');
    expect(await app.waiting()).toEqual([]);
    const held = app.told().project?.look?.held;
    expect(held?.map(({ agent }) => agent) ?? []).toEqual(held ? ['grok'] : []);
  });

  it('is asked without it when the folder is off the list on the Mac, and then the copy goes', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    app.t.server.repo.deleteProject(app.projectId);
    const refused = await app.ask(run('ls -A'));
    expect(refused).toMatchObject({ status: 'failed', problem: '“shop” was not found on your Mac, so it did not go in. Nothing was asked.', told: '' });
    const { status, body } = await app.t.api<{ run: { id: string } }>(`/api/runs/${refused.runId}/again`, 'POST', { withoutProject: true });
    expect(status).toBe(202);
    expect((await app.answered(body.run.id)).status).toBe('completed');

    const again = await ShopApp.start(SHOP);
    await again.choose();
    await again.ask(change('src/price.js', 'two'));
    const id = await again.begin(run('echo here > shop/here.txt; sleep 30'));
    await again.t.waitFor(() => fs.existsSync(again.inside('here.txt')), 'the command');
    again.t.server.repo.deleteProject(again.projectId);
    expect(await again.answered(id)).toMatchObject({ status: 'failed', problem: 'You took “shop” out of the workspace.' });
    const next = await again.ask(run('ls -A'));
    expect(next.status).toBe('completed');
    expect(next.content).not.toContain('shop');
    expect(again.names()).toEqual(['from-you', 'results']);
    expect(again.told().project).toMatchObject({ state: 'out' });
    expect(fs.readdirSync(again.bases())).toEqual([]);
  });

  it('is out once the folder is off the list on the Mac, and that is said once', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('ls'));
    app.t.server.repo.deleteProject(app.projectId);
    const words = '“shop” is not on the list on your Mac any more, so its copy was taken out of the workspace.';
    const next = await app.ask(run('ls -A'));
    expect(next).toMatchObject({ status: 'completed', notices: [words], detail: { project: { notes: [words] } } });
    // Whoever works there hears nothing of a folder that is not there.
    expect(next.told).not.toContain("A copy of the person's project is in");
    expect(app.told().project).toMatchObject({ state: 'out' });
    expect((await app.ask(run('ls -A'))).notices).toEqual([]);
  });

  it('can be in a conversation from its first question on', async () => {
    const app = await ShopApp.start(SHOP);
    const phone = await app.onPhone();
    const begin = (o: object = {}) => phone.ask<{ thread?: { id: string }; error?: { problem?: string; message: string } }>('/api/threads', 'POST', {
      title: 'New', machine: { project: { project: app.projectId, media: false, suggests: true, ...o } },
    });
    expect(await begin()).toMatchObject({ status: 403, body: { error: { problem: 'switch_on_again', message: '“shop” stays out until you say yes to it once more.' } } });
    expect(await app.choose({}, null)).toBe(200);
    expect((await begin({ media: true })).status).toBe(403);
    const { body } = await begin();
    app.threadId = body.thread!.id;
    expect(app.here()).toMatchObject({ state: 'wanted', suggests: true });
    expect((await begin()).status).toBe(403);
    expect((await app.ask(run('ls shop'))).notices).toEqual(['In: 5 files of “shop”.']);
  });
});

describe('the app ends in the middle', { timeout: 120_000 }, () => {
  const line = MachineLine.prototype;
  const isCommand = (part: string) => (_job: string, command: string): boolean => command.includes(part);

  it.each<[string, (app: ShopApp) => void]>([
    ['before the first file is there', (app) => endAt(app, line, 'fill')],
    ['when all files were sent', (app) => endAt(app, line, 'fill', { isAfter: true })],
    ['before it gets its name', (app) => endAt(app, line, 'run', { isIt: isCommand(' mv -- ') })],
    ['when it has its name', (app) => endAt(app, line, 'run', { isAfter: true, isIt: isCommand(' mv -- ') })],
  ])('of putting it in: %s', async (_when, end) => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    end(app);
    await app.ask(run('ls'));
    vi.restoreAllMocks();
    await app.startFrozen();
    expect(app.here()).toMatchObject({ state: 'wanted', isUnseen: false });
    const next = await app.ask(run('ls -A'));
    expect(next.notices).toEqual(['In: 5 files of “shop”.']);
    // Nothing of the first try is left over, and it did not count for a folder of somebody else.
    expect(app.names()).toEqual(['from-you', 'results', 'shop']);
    expect(app.copy()).toEqual(SHOP);
    expect(fs.readdirSync(`${app.bases()}/${app.threadId}`)).toHaveLength(1);
    expect(app.onMac()).toEqual(SHOP);
  });

  it.each([['with its end', false], ['at once', true]])('of an answer that has changed something, %s', async (_how, isAtOnce) => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    const id = await app.begin(run('echo two > shop/src/price.js; echo done > shop/done.txt; sleep 30'));
    await app.t.waitFor(() => app.here()?.inside && fs.existsSync(app.inside('done.txt')), 'the command');
    if (isAtOnce) {
      app.freeze();
      await app.startFrozen();
    } else await app.restart();
    expect(app.t.server.repo.getRun(id)!.status).not.toBe('running');
    expect(app.here()).toMatchObject({ state: 'in', isUnseen: true });
    expect(await app.card()).toBeUndefined();
    // The next answer finds it before it begins, and it stays the work of the one before.
    const next = await app.ask(run('ls shop'), 'grok');
    expect(next.told).toContain('Waits for their yes: src/price.js and 1 new file');
    expect(await app.waiting()).toEqual(['done.txt', 'src/price.js']);
    expect((await app.file('done.txt'))?.by.map(({ agent }) => agent)).toEqual(['claude']);
    expect(app.told().project?.isUnseen).toBe(false);
    expect(app.onMac()).toEqual(SHOP);
  });

  it.each<[string, (app: ShopApp) => void]>([
    ['before anybody looks', (app) => endAt(app, line, 'walk')],
    ['before a file is fetched', (app) => endAt(app, line, 'pieces')],
    ['before it is on the card', (app) => endAt(app, FileChanges.prototype, 'bringBack')],
    ['when it is on the card, and the app does not know yet', (app) => endAt(app, FileChanges.prototype, 'bringBack', { isAfter: true })],
  ])('of looking what has changed: %s', async (_when, end) => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('ls'));
    end(app);
    await app.ask(run('echo two > shop/src/price.js; rm shop/README.md'));
    vi.restoreAllMocks();
    await app.startFrozen();
    expect(app.here()).toMatchObject({ state: 'in', isUnseen: true });
    expect((await app.find()).status).toBe(200);
    expect(await app.waiting()).toEqual(['README.md', 'src/price.js']);
    expect(app.told().project?.isUnseen).toBe(false);
    expect((await app.sets())).toHaveLength(1);
    expect((await app.apply()).status).toBe(200);
    expect(app.onMac()).toEqual(app.copy());
    await app.ask(run('ls'));
    expect(await app.card()).toBeUndefined();
  });

  it.each<[string, (app: ShopApp) => void]>([
    ['before the first file is there', (app) => endAt(app, line, 'fill')],
    ['when all files were sent', (app) => endAt(app, line, 'fill', { isAfter: true })],
  ])('of bringing in what changed on the Mac: %s', async (_when, end) => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/cart.js', 'by the AI'));
    write(app.mac(), { 'src/price.js': 'dear\n' });
    fs.rmSync(app.mac('README.md'));
    await app.change({ bring: true });
    end(app);
    await app.ask(run('ls'));
    vi.restoreAllMocks();
    await app.startFrozen();
    expect(app.here()?.wish).toEqual({ bring: true, over: [] });
    await app.ask(run('ls'));
    expect(app.copy()).toEqual({ ...app.onMac(), 'src/cart.js': 'by the AI\n' });
    expect(await app.waiting()).toEqual(['src/cart.js']);
    expect(app.told().project).not.toHaveProperty('wish');
    expect(app.told().project).not.toHaveProperty('onMac');
  });

  it.each<[string, string, string]>([
    ['the owner writes on', 'dear\nand good\n', 'very dear\nand good\n'],
    ['the owner takes it back', 'dear\n', SHOP['src/price.js']],
    ['the owner writes it anew', 'dear\n', 'cheap\n'],
  ])('of bringing in, and before the next question %s', async (_what, first, then) => {
    const app = await ShopApp.start({ ...SHOP, 'old.js': 'old\n' });
    await app.choose();
    await app.ask(run('ls'));
    write(app.mac(), { 'src/price.js': first, 'new.js': 'new\n' });
    fs.rmSync(app.mac('old.js'));
    await app.change({ bring: true });
    endAt(app, line, 'fill', { isAfter: true });
    await app.ask(run('ls'));
    vi.restoreAllMocks();
    await app.startFrozen();
    expect(app.copy()['src/price.js']).toBe(first);
    // What went in is there, and no AI has touched it.
    write(app.mac(), { 'src/price.js': then, 'old.js': 'old\n' });
    fs.rmSync(app.mac('new.js'));
    const mine = app.onMac();
    await app.change({ bring: false });
    await app.ask(run('echo two > shop/src/cart.js'));
    expect(await app.waiting()).toEqual(['src/cart.js']);
    expect(app.onMac()).toEqual(mine);
    // On the Mac it is another one now, and that can still be brought in.
    await app.change({ bring: true });
    await app.ask(run('ls'));
    expect(app.copy()).toEqual({ ...mine, 'src/cart.js': 'two\n' });
    expect(await app.waiting()).toEqual(['src/cart.js']);
  });

  it('of bringing in by a Stop', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('ls'));
    write(app.mac(), { 'src/price.js': 'dear\n' });
    await app.change({ bring: true });
    const real = line.fill;
    vi.spyOn(line, 'fill').mockImplementationOnce(async function (this: MachineLine, ...args) {
      const result = await real.apply(this, args);
      const active = app.t.server.repo.getActiveRun(app.threadId)!;
      expect((await app.t.api(`/api/runs/${active.id}/stop`, 'POST', {})).status).toBe(200);
      return result;
    });
    expect((await app.ask(run('ls'))).status).not.toBe('completed');
    await app.t.server.machines.settled();
    write(app.mac(), { 'src/price.js': SHOP['src/price.js'] });
    await app.change({ bring: false });
    // An AI goes on from the version that went in, so only what it did itself is its own.
    await app.ask(run('echo more >> shop/src/price.js'));
    const file = await app.file('src/price.js');
    expect(file).toMatchObject({ added: 1, removed: 0, by: [{ agent: 'claude' }] });
    expect(app.copy()['src/price.js']).toBe('dear\nmore\n');
  });

  it('of applying, and of undoing', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    endAt(app, ChangeStore.prototype, 'settle');
    const { id } = await app.apply();
    vi.restoreAllMocks();
    await app.startFrozen();
    // It is finished at the start, or taken back. Either way the app knows what is on the Mac.
    const first = (await app.sets()).find((set) => set.id === id)!;
    expect(app.onMac()['src/price.js']).toBe(first.status === 'applied' ? 'two\n' : SHOP['src/price.js']);
    if (first.status !== 'applied') await app.apply();
    await app.ask(run('ls'));
    expect(await app.card()).toBeUndefined();
    expect(app.told().project).not.toHaveProperty('onMac');

    endAt(app, ChangeStore.prototype, 'settle');
    await app.undo(id);
    vi.restoreAllMocks();
    await app.startFrozen();
    const { status } = (await app.sets()).find((set) => set.id === id)!;
    expect(app.onMac()['src/price.js']).toBe(status === 'undone' ? SHOP['src/price.js'] : 'two\n');
    await app.ask(run('ls'));
    expect(await app.card()).toBeUndefined();
    expect(app.told().project).not.toHaveProperty('onMac');
    expect(app.told().project?.look?.notTaken).toBe(status === 'undone' ? 1 : undefined);
  });

  it('of taking it out', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('ls'));
    await app.takeOut();
    endAt(app, line, 'run', { isIt: isCommand('rm -rf') });
    await app.ask(run('ls'));
    vi.restoreAllMocks();
    await app.startFrozen();
    expect(app.names()).toContain('shop');
    const next = await app.ask(run('ls -A'));
    expect(next.content).not.toContain('shop');
    expect(app.names()).toEqual(['from-you', 'results']);
  });

  it('of making the workspace a new one', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('ls'));
    endAt(app, ProjectRows.prototype, 'forgetBase');
    await app.t.api(`/api/machines/${app.t.store.ofThread(app.threadId)!.id}/fresh`, 'POST', {});
    vi.restoreAllMocks();
    await app.startFrozen();
    // Whoever does not know that it was wanted has to ask for it, and nothing begins with an empty folder.
    if (app.here()?.state !== 'wanted') {
      expect((await app.ask(run('ls'))).problem).toBe('The workspace is new, so “shop” is not in it any more. Nothing was asked.');
      expect(await app.change({ putAgain: true })).toBe(200);
    }
    expect((await app.ask(run('ls'))).notices).toEqual(['In: 5 files of “shop”.']);
    expect(app.copy()).toEqual(SHOP);
  });
});

describe('a workspace that is another one', { timeout: 120_000 }, () => {
  it('gets the project anew after Start fresh, with what waits on the card', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(run('echo two > shop/src/price.js; echo new > shop/new.txt; mkdir shop/node_modules; echo x > shop/node_modules/x.js; echo here > note.txt'));
    write(app.mac(), { 'src/cart.js': 'by the owner\n' });
    const machine = app.t.store.ofThread(app.threadId)!.id;
    expect((await app.t.api(`/api/machines/${machine}/fresh`, 'POST', {})).status).toBe(200);
    expect(app.told().project).toMatchObject({ state: 'wanted' });
    expect(await app.waiting()).toEqual(['new.txt', 'src/price.js']);

    const next = await app.ask(run('ls'));
    expect(next.notices).toEqual(['In: 5 files of “shop”.']);
    expect(next.told).toContain('Waits for their yes: src/price.js and 1 new file');
    expect(app.names()).toEqual(['from-you', 'results', 'shop']);
    expect(app.copy()).toEqual({ ...SHOP, 'src/cart.js': 'by the owner\n', 'src/price.js': 'two\n', 'new.txt': 'new\n' });
    // It goes on from there, and an answer that takes one of them back takes it off the card.
    await app.ask(run(`rm shop/new.txt; printf 'three\n' > shop/src/price.js`));
    expect(await app.waiting()).toEqual(['src/price.js']);
    await app.apply();
    expect(app.onMac()).toEqual(app.copy());
  });

  it('has no yes any more after a backup was restored, and nobody without the right to files gets in', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    const copy = `${app.root}/copy.db`;
    await backUp(app.root, copy);
    await app.ask(change('src/cart.js', 'later'));
    await app.t.close();
    expect(await restore(app.root, copy)).toContain('A copy of a project can still be in them. Start fresh deletes it.');

    await app.boot();
    expect((await app.ask(run('ls -A'))).detail).toBeNull();
    // As the owner does it on the Mac, after a look at them.
    app.t.server.repo.db.run('UPDATE machine_setup SET is_on = 1');
    expect(app.here()).toMatchObject({ state: 'out' });
    expect(app.names()).toContain('shop');
    app.allow('grok', { files: false });
    expect((await app.ask(run('ls -A'), 'grok')).notices).toEqual([
      'Grok answers without the workspace. “shop” was in it, and you have not let Grok read files. Start fresh lets it in.',
    ]);
    expect((await app.ask(run('ls'))).told).not.toContain("the person's project");
    expect(await app.waiting()).toEqual(['src/price.js']);

    expect(await app.choose()).toBe(200);
    const next = await app.ask(run('ls'));
    expect(next.notices).toEqual(['In: 5 files of “shop”.']);
    expect(app.names()).toEqual(['from-you', 'results', 'shop']);
    // What waits on the card is in it, and what only the workspace of before had is not.
    expect(app.copy()).toEqual({ ...SHOP, 'src/price.js': 'two\n' });
    await app.ask(run('rm shop/src/cart.js'));
    expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
    await app.apply();
    expect(app.onMac()).toEqual(app.copy());
  });
});
