import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MachineAnswer, MachineNews } from '../src/shared/machines.js';
import { isWay, Talk } from './going-back.js';
import { run } from './machines-engine.js';
import { write } from './project-ground.js';
import { closeApps, ShopApp } from './project-whole-way.js';
import { removeRoots } from './restore-harness.js';

/** A project and going back on one way, as an owner goes it with two devices. The real server, the real copies and pretend workspaces. */

afterEach(async () => {
  await closeApps();
  removeRoots();
});

const SHOP = { 'src/cart.js': 'none\n', 'src/price.js': 'one\n', 'README.md': 'A shop.\n' };
const change = (name: string, text: string): string => run(`printf '${text}\\n' > shop/${name}`, 'Changing it');
const talkOf = (app: ShopApp): Talk => new Talk(app.t, app.threadId);
const kept = (app: ShopApp): string[] => {
  const states = path.join(app.t.home, 'states');
  return fs.existsSync(states) ? fs.readdirSync(states) : [];
};

/** A device that has the conversation open: it knows only what it was told and what it asks for then. */
class Screen {
  private seen = 0;
  news: MachineNews | null = null;
  constructor(private readonly app: ShopApp) {
    this.listen();
  }
  /** Hears everything that came since. True: what it shows of older answers has to be asked for anew. */
  listen(): boolean {
    const all = this.app.t.server.repo.getEventsAfter(this.app.threadId, this.seen, 100_000);
    this.seen = all.at(-1)?.seq ?? this.seen;
    const told = all.filter(({ type }) => type === 'machine.updated').map(({ payload }) => payload as unknown as MachineNews);
    const before = this.news?.wentBackAt;
    this.news = told.at(-1) ?? this.news;
    return this.news?.wentBackAt !== before;
  }
  answer = (id: string): Promise<MachineAnswer> => talkOf(this.app).answer(id);
}

describe('a project and going back', { timeout: 240_000 }, () => {
  for (const isRestarted of [false, true]) {
    it(`the whole way, ${isRestarted ? 'with a new start of the app after every step' : 'while the app runs'}`, async () => {
      const app = await ShopApp.start(SHOP);
      const next = async (): Promise<void> => {
        if (isRestarted) await app.restart();
      };
      expect(await app.choose()).toBe(200);
      const one = await app.ask(change('src/price.js', 'two'));
      expect((await app.apply()).status).toBe(200);
      await next();
      const two = await app.ask(change('src/cart.js', 'full'));
      const three = await app.ask(change('src/price.js', 'three'), 'grok');
      const onMac = { ...SHOP, 'src/price.js': 'two\n' };
      const now = { ...SHOP, 'src/cart.js': 'full\n', 'src/price.js': 'three\n' };
      expect(app.copy()).toEqual(now);
      expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
      await next();

      // Back to before the second one
      const other = new Screen(app);
      const way = isWay((await other.answer(two.messageId)).back)!;
      expect(way).toMatchObject({ answers: 2, steps: 2, project: { name: 'shop', isAnew: false }, canTryAgain: false });
      expect(await talkOf(app).back({ to: two.messageId })).toMatchObject({ status: 200, body: { at: way.at } });
      // The other device hears of it, and finds the same as this one.
      expect(other.listen()).toBe(true);
      expect(other.news).toMatchObject({ project: { state: 'in', name: 'shop', isUnseen: false }, hasMoments: true, machine: { state: 'asleep' } });
      expect(await other.answer(one.messageId)).not.toHaveProperty('takenBackAt');
      for (const { messageId } of [two, three]) expect((await other.answer(messageId)).takenBackAt).toBe(other.news!.wentBackAt);
      expect(await other.answer(three.messageId)).toMatchObject({ undo: { answers: 0 } });
      expect(app.copy()).toEqual(onMac);
      expect(app.onMac()).toEqual(onMac);

      // The card stays, with the names of those who made it
      expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
      expect((await app.file('src/price.js'))?.by.map(({ agent }) => agent)).toEqual(['grok']);
      await next();

      // A new question
      write(app.mac(), { 'README.md': 'A shop of mine.\n' });
      const instead = await app.ask(change('src/cart.js', 'half'));
      expect(instead).toMatchObject({ status: 'completed', notices: ['The answer works with the older copy. 1 file changed on your Mac since then.'] });
      expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
      // It has made this one anew, on top of nothing of what was taken back.
      expect(await app.file('src/cart.js')).toMatchObject({ by: [{ agent: 'claude', messageId: instead.messageId }], added: 1, removed: 1 });
      expect((await app.file('src/price.js'))?.by.map(({ messageId }) => messageId)).toEqual([three.messageId]);
      expect(app.told().project).toMatchObject({ onMac: { changed: 1, both: [] } });
      await next();

      // Undo
      const second = new Screen(app);
      expect(await second.answer(three.messageId)).toMatchObject({ undo: { answers: 1 } });
      expect((await talkOf(app).back({ undo: true })).status).toBe(200);
      expect(second.listen()).toBe(true);
      // To undo that in its turn would take back the two that are there again.
      expect(await second.answer(instead.messageId)).toMatchObject({ takenBackAt: expect.any(Number), undo: { answers: 2 } });
      for (const { messageId } of [one, two, three]) expect(await second.answer(messageId)).not.toHaveProperty('takenBackAt');
      expect(app.copy()).toEqual(now);
      // What was on the card then is in the workspace again, and what the last one made is on the card and nowhere else.
      expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
      expect((await app.file('src/cart.js'))?.by.map(({ messageId }) => messageId)).toEqual([instead.messageId]);
      await next();

      // Back and try again
      const third = await second.answer(three.messageId);
      expect(third.back).toMatchObject({ canTryAgain: false });
      const last = await app.ask(change('src/price.js', 'four'), 'grok');
      await next();
      expect((await talkOf(app).answer(last.messageId)).back).toMatchObject({ answers: 1, canTryAgain: true });
      const { status, body } = await talkOf(app).back({ to: last.messageId, again: true });
      expect(status).toBe(200);
      const again = await app.answered(body.run!.id);
      expect(again).toMatchObject({ status: 'completed', notices: ['The answer works with the older copy. 1 file changed on your Mac since then.'] });
      expect((await talkOf(app).answer(last.messageId)).takenBackAt).toBe(app.news().wentBackAt);
      expect(app.copy()).toEqual({ ...now, 'src/price.js': 'four\n' });
      expect((await app.file('src/price.js'))?.by.map(({ messageId }) => messageId)).toContain(again.messageId);
      await next();

      // Back to the beginning
      const before = await app.waiting();
      expect((await talkOf(app).answer(one.messageId)).back).toMatchObject({ project: { name: 'shop', isAnew: true } });
      expect((await talkOf(app).back({ to: one.messageId })).status).toBe(200);
      expect(app.t.areThere()).toEqual([]);
      expect(app.told()).toMatchObject({ project: { state: 'wanted' }, hasMoments: true, wentBackAt: expect.any(Number) });
      expect(await app.waiting()).toEqual(before);
      await next();
      const anew = await app.ask(run('cat shop/README.md'));
      expect(anew.notices).toEqual(['In: 3 files of “shop”.']);
      expect(anew.content).toContain('A shop of mine.');
      // What waits is in the copy from the beginning, on top of how it is on the Mac now. Nobody has touched the cart since Undo, so what
      // the answer before that made of it still waits.
      expect(app.copy()).toEqual({ 'README.md': 'A shop of mine.\n', 'src/cart.js': 'half\n', 'src/price.js': 'four\n' });
      expect(await app.waiting()).toEqual(before);
      await next();

      // Start fresh
      expect(kept(app).length).toBeGreaterThan(0);
      const asked = talkOf(app);
      expect((await app.t.api(`/api/machines/${asked.id}/fresh`, 'POST', {})).status).toBe(200);
      expect([app.t.areThere(), kept(app)]).toEqual([[], []]);
      expect(app.told()).toMatchObject({ project: { state: 'wanted', name: 'shop' } });
      for (const gone of ['hasMoments', 'wentBackAt']) expect(app.told()).not.toHaveProperty(gone);
      for (const { messageId } of [one, two, three, instead, last, again, anew]) {
        const answer = await asked.answer(messageId);
        expect(isWay(answer.back)).toBeNull();
        expect(answer).not.toHaveProperty('undo');
        // Before the last one it was empty, as it is now, so there is nothing to do.
        expect((await asked.back({ to: messageId })).status).toBe(messageId === anew.messageId ? 200 : 409);
      }
      expect([app.t.areThere(), kept(app)]).toEqual([[], []]);
      expect((await asked.back({ undo: true })).status).toBe(409);
      expect((await asked.detail()).moments).toMatchObject({ list: [], bytes: 0 });
      await next();
      expect(await app.ask(run('ls shop'))).toMatchObject({ status: 'completed', notices: ['In: 3 files of “shop”.'] });
      expect(app.onMac()).toEqual({ ...onMac, 'README.md': 'A shop of mine.\n' });
      // Only what belongs to the copy of now is kept to compare with it.
      expect(fs.readdirSync(app.bases())).toEqual([app.threadId]);
      expect(fs.readdirSync(path.join(app.bases(), app.threadId))).toHaveLength(1);
    });
  }

  it('a Relay that waits after a failed step goes on in what is there after going back, and hears of it', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    let isFailing = true;
    app.t.h.fail = ({ agent }) => isFailing && agent === 'grok';
    const { id } = await app.t.start(app.threadId, 'relay', {
      relayConfig: [{ agentId: 'claude', role: 'Writes' }, { agentId: 'grok', role: 'Checks' }], content: run('echo more >> shop/src/price.js'),
    });
    expect((await app.t.finish(id)).status).toBe('paused_on_error');
    const talk = talkOf(app);
    const [first] = app.t.messages(id, 'relay_step');
    expect((await talk.answer(first!.id)).back).toMatchObject({ isRelay: true, answers: 1, canTryAgain: false });
    expect((await talk.back({ to: first!.id })).status).toBe(200);
    expect(app.copy()['src/price.js']).toBe('two\n');

    isFailing = false;
    expect((await app.t.api(`/api/runs/${id}/relay-resume`, 'POST', { action: 'retry' })).status).toBe(202);
    expect((await app.t.finish(id)).status).toBe('completed');
    const { system } = app.t.calls.at(-1)!;
    expect(system).toContain('The person took this computer back to how it was before an earlier question.');
    // What the first step did there is not told as if it were still there.
    expect(system.slice(system.lastIndexOf('<workspace_state>')).split('</workspace_state>')[0]).not.toContain('echo more');
    expect(app.copy()['src/price.js']).toBe('two\nmore\n');
    const second = app.t.messages(id, 'relay_step').at(-1)!;
    expect((await talk.answer(first!.id)).takenBackAt).toBe(app.news().wentBackAt);
    expect((await talk.answer(second.id)).back).toMatchObject({ isRelay: true, answers: 1, steps: 1 });
    expect((await talk.back({ to: second.id })).status).toBe(200);
    expect(app.copy()['src/price.js']).toBe('two\n');
  });

  it('what a stopped answer left there goes with it, and comes back under its name with Undo', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    const id = await app.begin(run('echo stopped > shop/src/cart.js; sleep 60'), 'grok');
    await app.t.waitFor(() => app.copy()['src/cart.js'] === 'stopped\n', 'the command');
    expect((await app.t.api(`/api/runs/${id}/stop`, 'POST', {})).status).toBe(200);
    const stopped = await app.answered(id);
    await app.t.server.machines.settled();
    expect(app.here()).toMatchObject({ isUnseen: true });
    const talk = talkOf(app);
    expect((await talk.back({ to: stopped.messageId })).status).toBe(200);
    // There is nothing to look for any more.
    expect(app.here()).toMatchObject({ isUnseen: false });
    await app.ask(run('ls'));
    expect(await app.waiting()).toEqual(['src/price.js']);
    expect((await talk.back({ undo: true })).status).toBe(200);
    expect(app.here()).toMatchObject({ isUnseen: true });
    await app.ask(run('ls'));
    expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
    expect((await app.file('src/cart.js'))?.by.map(({ agent, messageId }) => [agent, messageId])).toEqual([['grok', stopped.messageId]]);
  });

  it('who may not read files is let in where no project was yet, and nowhere else', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { files: false });
    const hello = await app.ask(run('echo hello > hello.txt'), 'grok');
    expect(hello.notices).toEqual([]);
    await app.choose();
    const one = await app.ask(change('src/price.js', 'two'));
    await app.takeOut();
    const isOut = ['Grok answers without the workspace. “shop” was in it, and you have not let Grok read files. Start fresh lets it in.'];
    expect((await app.ask(run('ls -A'), 'grok')).notices).toEqual(isOut);
    const talk = talkOf(app);
    expect((await talk.back({ to: one.messageId })).status).toBe(200);
    expect(await app.ask(run('ls -A'), 'grok')).toMatchObject({ notices: [], content: expect.stringContaining('hello.txt') });
    expect(app.names()).not.toContain('shop');
    expect((await talk.back({ undo: true })).status).toBe(200);
    expect((await app.ask(run('ls -A'), 'grok')).notices).toEqual(isOut);
  });
});
