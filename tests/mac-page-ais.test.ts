import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { tryOut, TryStep } from '../src/server/linked/adapter.js';
import { KNOWN_AIS } from '../src/server/linked/known-ais.js';
import { openLink } from '../src/server/linked/link.js';
import { permitsOf } from '../src/server/linked/permit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi, OpenLink } from '../src/server/linked/types.js';
import { Repository } from '../src/server/db/repo.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { MAX_LINKED } from '../src/shared/linked.js';
import { addLinked, CLOUD, GARAGE, STUDY, type LinkedInput } from './linked-harness.js';
import { openMac, send, type Visitor, type VisitedMac } from './mac-page-visitor.js';
import { startStandInChat } from './stand-in-chat.js';
import { ollama, others, Reply, startLists, type Lists } from './stand-in-lists.js';

const KEY = 'made-up-key-of-a-company';
const TIRED = 'This model needs more memory than your computer has.';

let mac: VisitedMac;
const servers: Lists[] = [];
/** What was tested, and what the test says. */
let tested: OpenLink[];
let answers: (link: OpenLink, signal: AbortSignal) => AsyncIterable<TryStep> | TryStep[];

const test: typeof tryOut = async function* (link, _deps, signal) {
  tested.push(structuredClone(link));
  yield* answers(link, signal);
};
async function open(more: Parameters<typeof openMac>[0] = {}): Promise<Visitor> {
  await mac?.close();
  mac = await openMac({ ...more, ais: { isOnlyOne: () => false, isBuilt: () => true, tryOut: test, look: [], ...more?.ais } });
  return mac.visitor.press('Other AIs');
}
beforeEach(() => {
  [tested, answers] = [[], () => [{ step: 'loading' }, { step: 'reading' }, { step: 'answered', speed: { reads: 500, writes: 20 } }]];
});
afterEach(async () => {
  await mac.close();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(said: Lists['answers']): Promise<Lists> {
  const server = await startLists(said);
  servers.push(server);
  return server;
}
const store = () => new LinkedStore(mac.db);
const permits = () => permitsOf(mac.config.dataDir);
const only = (): LinkedAi => store().there()[0]!;
/** Linked already, with its file on this Mac. */
function linked(input: LinkedInput, key?: string): LinkedAi {
  const ai = addLinked(mac.db, input);
  permits().write(ai.id, { address: ai.address!, place: ai.place, ...(key ? { key } : {}) });
  return ai;
}
const openAi = (ai: Pick<LinkedAi, 'id'>, step = ''): Promise<Visitor> => mac.visitor.open(`${mac.page.url}ais/a/${ai.id}${step}`);
/** Ollama on this Mac, found by the button for it. */
async function lookFor(server: Lists, choice = 'ollama'): Promise<Visitor> {
  await open({ ais: { look: [{ port: server.port, choice }] } });
  return mac.visitor.press('Look for AIs on this Mac');
}
const allFiles = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) => path.join(dir, name)).filter((file) => fs.statSync(file).isFile());
const whereIs = (text: string): string[] => allFiles(mac.dir).filter((file) => fs.readFileSync(file).includes(text)).map((file) => path.relative(mac.config.dataDir, file));

describe('from “I have Ollama” to the first question', () => {
  it('takes four taps, and nothing is linked before the last one', async () => {
    const server = await serve(ollama());
    const v = await lookFor(server);
    expect(v.title).toBe('Found on this Mac');
    await v.press('Ollama');
    expect(v.title).toBe('Which model?');
    await v.press('Go on', { fast: 'small:8b', tokens: '16384' });
    expect(v.title).toBe('What do you want to call it?');
    expect(v.document.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe('Small');
    expect(v.text).toContain('Also in scheduled tasks that “Whoever has room” does.');
    expect(v.text).not.toContain('home network');
    expect(store().all()).toEqual([]);
    expect(tested).toEqual([]);
    await v.press('Link it', { name: 'Study', choice: 'app' });
    expect(v.title).toBe('Study is linked');
    expect(v.text).toContain('It answers on this Mac. Costs nothing.');
    expect(v.text).toContain('@study What is a good name for a cat?');
    // On the way to the first answer the app asks for a code, and nobody has to guess where it is.
    expect(v.text).toContain('The first time it asks for a code. The Terminal shows it when AI-Collab starts, and “npm run auth:pair” shows a new one.');
    expect(v.link('Open AI-Collab').href).toBe(`http://127.0.0.1:${mac.config.port}/`);

    expect(only()).toMatchObject({
      name: 'Study', short: 'study', choice: 'ollama', speaks: 'ollama', place: 'this-mac', placeName: 'Ollama', address: server.url, isOn: true, byItself: true,
      settings: { models: { fast: 'small:8b', deep: 'small:8b' }, context: 16_384, thinks: 'ollama', price: null, speed: { reads: 500, writes: 20 }, mayLead: false },
    });
    expect(only().settings.testedAt).toBeGreaterThan(0);
    expect(permits().read(only().id)).toEqual({ address: server.url, place: 'this-mac' });
    expect(tested).toHaveLength(1);
    expect(tested[0]!.ai.settings).toMatchObject({ models: { fast: 'small:8b' }, context: 16_384 });
  });

  it('says how to go on to AI-Collab, also in the middle of the set-up', async () => {
    for (const [isRunning, isBuilt, says] of [
      [true, true, null],
      [false, true, 'AI-Collab is not running. Close this page, and then type “npm start”'],
      [false, false, 'AI-Collab is not set up yet. Close this page and go on with step 2 of the README. Or, to use it only on this Mac for now, type “npm run build” and then “npm start”'],
    ] as const) {
      await open({ isAppRunning: async () => isRunning, ais: { isBuilt: () => isBuilt } });
      const v = await openAi(linked(STUDY), '/linked');
      if (says) expect(v.text).toContain(says);
      else expect(v.text).not.toMatch(/npm start|npm run build/);
      expect(v.text).toContain(isRunning ? '“npm run auth:pair” in the Terminal shows one.' : 'The Terminal shows it when AI-Collab starts');
      expect(v.link('Open AI-Collab').className).toBe(isRunning ? 'btn main' : 'btn ');
    }
    const steps = fs.readFileSync(path.join(import.meta.dirname, '../README.md'), 'utf8').split('## Set it up on your Mac')[1]!;
    expect(steps).toMatch(/\*\*1\. Get the app[^]*npm run ais[^]*\*\*2\. /);
  });

  it('asks for real, with the room that the owner chose, and needs nothing afterwards', async () => {
    const chat = await startStandInChat();
    try {
      const v = await open({ ais: { look: [{ port: chat.port, choice: 'ollama' }], tryOut: undefined } });
      await v.press('Look for AIs on this Mac');
      await v.press('Ollama');
      await v.press('Go on', { fast: 'small:8b', tokens: '8192' });
      expect(chat.questions()).toEqual([]);
      await v.press('Link it', { name: 'Study', choice: 'app' });
      expect(v.title).toBe('Study is linked');
      expect(chat.questions().map(({ path, body }) => [path, body.model, (body.options as { num_ctx: number }).num_ctx])).toEqual([['/api/chat', 'small:8b:local', 8_192]]);
      expect(openLink({ db: mac.db, dataDir: mac.config.dataDir }, only().id)).toMatchObject({ ai: { name: 'Study' }, permit: { address: chat.url } });
      chat.habit = 'no-model';
      await openAi(only());
      await v.press('Test it again');
      expect(v.note).toMatch(/small:8b.* Nothing was changed\.$/);
      expect(only().isOn).toBe(true);
    } finally {
      await chat.close();
    }
  });

  it('says what to do when Ollama is not open, has no model, or is too old', async () => {
    const v = await open();
    expect(v.text).toContain('Do you have Ollama or LM Studio?');
    expect(v.link('Get Ollama').getAttribute('href')).toBe('https://ollama.com/download');
    await v.press('Look for AIs on this Mac');
    expect(v.title).toBe('Nothing was found');
    expect(v.text).toContain('Open Ollama or LM Studio, then look again.');

    const empty = await serve(ollama([{ name: 'large:120b-cloud' }]));
    await lookFor(empty);
    await mac.visitor.press('Ollama');
    expect(mac.visitor.title).toBe('Ollama has no model yet');
    expect(mac.visitor.text).toContain('One model is not shown, because ollama.com answers it and not your computer.');
    empty.answers = ollama();
    await mac.visitor.press('Look again');
    expect(mac.visitor.title).toBe('Which model?');

    const old = await serve({ ...ollama([], '0.17.0'), '/api/show': new Reply(404) });
    await lookFor(old);
    await mac.visitor.press('Ollama');
    expect(mac.visitor.note).toContain('This Ollama is too old');
  });

  it('asks with two models when the owner wants another one for Deep, with the room that both have', async () => {
    const v = await lookFor(await serve(ollama([{ name: 'small:8b' }, { name: 'large:30b', most: 8_192 }])));
    await v.press('Ollama');
    await v.press('Go on', { fast: 'small:8b', deep: 'large:30b', tokens: '16384' });
    await v.press('Link it', { choice: 'me' });
    expect(tested.map(({ ai }) => ai.settings.models)).toEqual([{ fast: 'small:8b', deep: 'large:30b' }]);
    expect(only()).toMatchObject({ byItself: false, settings: { models: { fast: 'small:8b', deep: 'large:30b' }, context: 8_192 } });
  });

  it('leads on to another model of the same Ollama, because a team needs two', async () => {
    const v = await lookFor(await serve(ollama()));
    await v.press('Ollama');
    await v.press('Go on');
    await v.press('Link it', { name: 'Study', choice: 'me' });
    await v.press('Link another model from Ollama');
    expect(v.title).toBe('Which model?');
    await v.press('Go on', { fast: 'tiny:1b' });
    await v.press('Link it', { name: 'Kitchen', choice: 'me' });
    expect(store().there().map(({ name }) => name)).toEqual(['Study', 'Kitchen']);
  });

  it('offers less when it would read for a long time', async () => {
    answers = () => [{ step: 'answered', speed: { reads: 30, writes: 4 } }];
    const v = await lookFor(await serve(ollama()));
    await v.press('Ollama');
    await v.press('Go on', { tokens: '16384' });
    await v.press('Link it', { name: 'Study', choice: 'me' });
    expect(v.text).toContain('Study takes its time');
    expect(v.text).toMatch(/it reads for about \d+ minutes before it answers/);
    await v.press('Let it read only');
    expect(only().settings.context).toBeLessThan(16_384);
    expect(v.title).toBe('Study is linked');
  });
});

describe('a test that fails', () => {
  it('leaves the new one switched off, says why, and can be repeated', async () => {
    answers = () => [{ step: 'loading' }, { step: 'failed', words: TIRED }];
    const v = await lookFor(await serve(ollama()));
    await v.press('Ollama');
    await v.press('Go on');
    await v.press('Link it', { name: 'Study', choice: 'app' });
    expect(v.title).toBe('Study');
    expect(v.note).toContain(TIRED);
    expect(v.text).toContain('Not tested yet');
    expect(only()).toMatchObject({ isOn: false, settings: { testedAt: null } });
    answers = () => [{ step: 'answered' }];
    await v.press('Test it');
    expect(v.title).toBe('Study is linked');
    expect(only().isOn).toBe(true);
  });

  it('says what goes on meanwhile, and can be stopped', async () => {
    let goOn = (): void => {};
    answers = async function* (_, signal): AsyncGenerator<TryStep> {
      for (const step of ['loading', 'reading', 'writing'] as const) {
        yield { step };
        if (step !== 'writing') await new Promise<void>((resolve) => { goOn = resolve; });
      }
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      yield { step: 'failed', words: 'Never seen.' };
    };
    await open();
    const ai = linked({ ...STUDY, isOn: false, address: (await serve(ollama())).url, settings: { ...STUDY.settings, testedAt: null } });
    const { origin } = new URL(mac.page.url);
    const headers = { origin, 'content-type': 'application/x-www-form-urlencoded' };
    const { headers: { location } } = await send(`${mac.page.url}ais/a/${ai.id}/test`, { method: 'POST', headers });
    expect(location).toContain('/ais/wait/');
    for (const words of ['The model is being loaded. This can take some minutes.', 'It reads the question. A slow computer needs some minutes for that.', 'It answers. When it has finished, it is ready to use.']) {
      await expect.poll(async () => (await send(origin + location!)).body).toContain(words);
      goOn();
    }
    await send(`${origin}${location}/stop`, { method: 'POST', headers });
    await mac.visitor.open(origin + location!);
    expect(mac.visitor.note).not.toContain('Never seen.');
    expect(mac.visitor.text).toContain('Not tested yet');
    expect(only().isOn).toBe(false);
  });

  it('leaves no key behind when the AI was removed meanwhile', async () => {
    await open();
    const ai = linked({ ...CLOUD, isOn: false });
    answers = () => {
      permits().remove(ai.id);
      mac.db.run('UPDATE linked_ais SET removed_at = 1, address = NULL WHERE id = ?', ai.id);
      return [{ step: 'answered' }];
    };
    const v = await openAi(ai, '/key');
    await v.press('Save and test', { key: KEY }).catch(() => null);
    expect(whereIs(KEY)).toEqual([]);
  });
});

describe('a company', () => {
  /** A program on this Mac that passes questions on, which takes the same way as a company with an address of its own. */
  async function atCompany(server: Lists, more: Parameters<typeof openMac>[0] = {}): Promise<Visitor> {
    const v = await open(more);
    await v.press('Link an AI');
    await v.press('Another address');
    await v.press('Go on', { address: `${server.url}/v1`, key: KEY });
    expect(v.title).toBe('Who answers there?');
    return v.press('Go on', { answers: 'company', company: 'Cloud Example' });
  }
  const priced = (prompt: string, completion: string) => ({ id: 'cloud-fast', context_length: 128_000, pricing: { prompt, completion } });

  it('says it loudly when no limit for a day is set', async () => {
    const NONE = 'There is no spending limit for a day.';
    const v = await atCompany(await serve(others([priced('0.0000005', '0.0000015')])));
    await v.press('Go on', { fast: 'cloud-fast' });
    expect(v.text).not.toContain(NONE);
    mac.config.maxDailyCostUsd = 0;
    const cloud = linked({ ...CLOUD }, KEY);
    expect((await openAi(cloud, '/name')).text).toContain(NONE);
    expect(v.text).toMatch(/Each answer costs money, up to your limit of \$\d+ per question\./);
    expect((await openAi(linked({ ...STUDY }), '/name')).text).not.toContain(NONE);
  });

  it('says what an answer costs, up to which limits, and where the questions go', async () => {
    const v = await atCompany(await serve(others([priced('0.0000005', '0.0000015')])));
    await v.press('Go on', { fast: 'cloud-fast' });
    expect(v.title).toBe('What do you want to call it?');
    expect(v.text).toMatch(/Each answer costs money, up to your limits of \$\d+ per question and \$\d+ per day\./);
    await v.press('Link it', { name: 'Cloud', choice: 'app', mayLead: true });
    expect(v.text).toMatch(/It answers at Cloud Example \(through a program on this Mac\)\. A usual answer costs about 0\.4 cents/);
    expect(only()).toMatchObject({ place: 'company', byItself: true, settings: { price: { fast: { in: 0.5, out: 1.5 }, from: 'list' }, mayLead: true, context: 128_000 } });
  });

  it('asks for the price when nobody says it, and takes no nonsense for one', async () => {
    const v = await atCompany(await serve(others(['cloud-fast'])));
    await v.press('Go on', { fast: 'cloud-fast' });
    expect(v.title).toBe('What does it cost?');
    await v.press('Save the price', { fastIn: 'cheap', fastOut: '2' });
    expect(v.note).toContain('Enter both prices as numbers');
    await v.press('Save the price', { fastIn: '$0,50', fastOut: '2' });
    await v.press('Link it', { name: 'Cloud', choice: 'me' });
    expect(only().settings.price).toMatchObject({ fast: { in: 0.5, out: 2 }, deep: { in: 0.5, out: 2 }, from: 'owner' });
    await openAi(only(), '/price');
    await v.press('I do not know it');
    expect(only().settings.price).toBeNull();
    expect(v.text).toContain('Price not known');
  });

  it('offers each number of pages once, and knows the one it has', async () => {
    const v = await atCompany(await serve(others(['cloud-fast'])));
    const rooms = () => [...v.document.querySelectorAll('select[name="tokens"] option')].map((option) => option.textContent);
    const chosen = () => v.document.querySelector('select[name="tokens"] option[selected]')?.textContent;
    expect(rooms()).toEqual(['About 6 pages', 'About 25 pages', 'About 27 pages']);
    expect(chosen()).toBe('About 25 pages');
    expect(v.text).toContain('Do not choose more than the model can read.');
    // One that was linked with more than the app sends at once.
    const large = linked({ ...CLOUD, address: `${(await serve(others(['cloud-fast', 'cloud-deep']))).url}/v1`, settings: { ...CLOUD.settings, context: 1_000_000 } }, KEY);
    await openAi(large, '/model');
    expect([rooms().length, chosen()]).toEqual([3, 'About 27 pages']);
  });

  describe('with a price of 0', () => {
    const FROM_IT = 'This 0 comes from the service itself, and no spending limit can stop answers that cost 0.';
    const FROM_OWNER = 'You entered this 0 for the old address, and no spending limit can stop answers that cost 0.';
    const valueOf = (v: Visitor, field: string) => v.document.querySelector<HTMLInputElement>(`input[name="${field}"]`)?.value;
    const free = priced('0', '0');
    const paid = { ...priced('0.0000005', '0.0000015'), id: 'cloud-deep' };
    /** As `server` says it, and asked by its address for a company behind a program. */
    const linkedAt = (server: Lists, price: LinkedAi['settings']['price'], choice = 'other'): LinkedAi =>
      linked({ ...CLOUD, choice, address: `${server.url}/v1`, settings: { ...CLOUD.settings, models: { fast: 'cloud-fast', deep: 'cloud-fast' }, price } }, KEY);
    const priceOf = (dollars: number, from: 'list' | 'owner') => ({ fast: { in: dollars, out: dollars }, deep: { in: dollars, out: dollars }, from, at: 1 });

    it('in its list is not believed before the owner confirms it', async () => {
      const v = await atCompany(await serve(others([free])));
      await v.press('Go on', { fast: 'cloud-fast' });
      expect(v.title).toBe('What does it cost?');
      expect(v.text).toContain(FROM_IT);
      expect([valueOf(v, 'fastIn'), valueOf(v, 'fastOut')]).toEqual(['0', '0']);
      const at = v.at;
      // Whoever goes round this page has no price.
      await v.open(at.replace('/price', '/name'));
      expect(v.text).toContain('Price not known.');
      expect(v.text).toContain('Each answer costs money');
      await v.open(at);
      await v.press('Save the price');
      expect(v.title).toBe('What do you want to call it?');
      expect(v.text).toMatch(/Its price is 0, so no spending limit stops it\..* Costs nothing \(/);
      expect(v.text).not.toMatch(/costs? money|cents/);
      await v.press('Link it', { name: 'Cloud', choice: 'app' });
      expect(v.text).toContain('Costs nothing');
      expect(v.text).not.toMatch(/costs? money/);
      expect(only().settings.price).toMatchObject({ fast: { in: 0, out: 0 }, deep: { in: 0, out: 0 }, from: 'owner' });
    });

    it('can be corrected, also when only one of the two models has it', async () => {
      const v = await atCompany(await serve(others([free, paid])));
      await v.press('Go on', { fast: 'cloud-fast', deep: 'cloud-deep' });
      expect(v.text).toContain(FROM_IT);
      expect(['fastIn', 'fastOut', 'deepIn', 'deepOut'].map((field) => valueOf(v, field))).toEqual(['0', '0', '0.5', '1.5']);
      await v.press('Save the price');
      expect(v.text).toMatch(/Some answers cost money, up to your limits/);
      await v.press('‹ Model');
      await v.press('Go on');
      await v.press('Save the price', { fastIn: '0.25', fastOut: '1' });
      expect(v.text).toMatch(/Each answer costs money, up to your limits/);
      await v.press('Link it', { name: 'Cloud', choice: 'me' });
      expect(only().settings.price).toMatchObject({ fast: { in: 0.25, out: 1 }, deep: { in: 0.5, out: 1.5 }, from: 'owner' });
    });

    it('is asked for as well when another model is chosen, but not at a service that the app knows', async () => {
      const server = await serve(others([paid, free]));
      await open();
      const ai = linkedAt(server, priceOf(0.5, 'list'));
      const v = await openAi(ai, '/model');
      await v.press('Go on', { fast: 'cloud-fast' });
      expect(v.text).toContain(FROM_IT);
      expect(only().settings.price).toMatchObject({ fast: { in: 0.5 } });
      await v.press('Save the price');
      expect(v.title).toBe('Change Cloud Example?');
      expect(v.text).not.toContain('cents');
      await v.press('Test it and keep it');
      expect(only().settings.price).toMatchObject({ fast: { in: 0, out: 0 }, from: 'owner' });
      await openAi(ai, '/model');
      await v.press('Go on', { fast: 'cloud-deep' });
      expect(v.title).toBe('Change Cloud Example?');
      expect(v.text).toContain('This can cost a few cents at most.');

      mac.db.run('DELETE FROM linked_ais');
      await openAi(linkedAt(server, null, 'openrouter'), '/model');
      await v.press('Go on', { fast: 'cloud-fast' });
      expect(v.title).toBe('Change Cloud Example?');
    });

    it('is asked for as well when its address changes', async () => {
      const server = await serve({ '/v2/models': { data: [free] }, '/v3/models': { data: [{ ...paid, id: 'cloud-fast' }] } });
      const v = await open();
      const move = async (price: LinkedAi['settings']['price'], path: string) => {
        mac.db.run('DELETE FROM linked_ais');
        [server.asked, tested] = [[], []];
        await openAi(linkedAt(server, price), '/address');
        await v.press('Save and test', { address: server.url + path });
      };
      await move(priceOf(0.5, 'list'), '/v2');
      expect(v.title).toBe('What does it cost?');
      expect(v.text).toContain(FROM_IT);
      expect([tested.length, only().address, only().settings.price!.fast.in]).toEqual([0, `${server.url}/v1`, 0.5]);
      await v.press('Save the price', { fastOut: '2' });
      expect(v.text).toContain(`From now on cloud-fast answers, at ${server.url}/v2.`);
      await v.press('Test it and keep it');
      expect(v.note).toBe('Cloud Example answers.');
      expect(only()).toMatchObject({ address: `${server.url}/v2`, settings: { price: { fast: { in: 0, out: 2 }, from: 'owner' }, context: 128_000 } });
      expect(permits().read(only().id)).toMatchObject({ address: `${server.url}/v2`, key: KEY });

      // What the owner typed counts, except a 0, because that was the price behind another address.
      await move(priceOf(0.7, 'owner'), '/v2');
      expect(v.note).toBe('Cloud Example answers.');
      expect([server.asked, only().settings.price!.fast.in]).toEqual([[], 0.7]);
      await move(priceOf(0, 'owner'), '/v4');
      expect(v.text).toContain(FROM_OWNER);
      await move(priceOf(0, 'owner'), '/v3');
      expect(v.note).toBe('Cloud Example answers.');
      expect(only().settings.price).toMatchObject({ fast: { in: 0.5, out: 1.5 }, from: 'list' });
    });
  });

  it('has its key in one file for the owner alone, and nowhere else', async () => {
    const server = await serve({ '/v1/models': (_: unknown, { authorization }: { authorization?: string }) => (authorization === `Bearer ${KEY}` ? { data: [priced('0', '0')] } : new Reply(401, { error: { message: `Incorrect API key provided: ${authorization}` } })) });
    const pages: string[] = [];
    const v = await atCompany(server);
    const look = () => pages.push(v.document.documentElement.outerHTML);
    look();
    await v.press('Go on', { fast: 'cloud-fast' });
    look();
    await v.press('Save the price');
    look();
    await v.press('Link it', { name: 'Cloud', choice: 'me' });
    look();
    for (const step of ['', '/key', '/address', '/model', '/remove']) {
      await openAi(only(), step);
      look();
    }
    expect(pages.filter((page) => page.includes(KEY))).toEqual([]);
    const file = path.join('linked', `${only().id.slice(4)}.json`);
    expect(whereIs(KEY)).toEqual([file]);
    expect(fs.statSync(path.join(mac.config.dataDir, file)).mode & 0o777).toBe(0o600);
  });

  it('counts what the test costs, and asks nothing when the limit of the day is reached', async () => {
    answers = () => [{ step: 'answered', costUsd: 0.25 }];
    await open();
    const ai = linked({ ...CLOUD, isOn: false }, KEY);
    const v = await openAi(ai);
    await v.press('Test it again');
    const repo = new Repository(mac.db);
    expect(repo.getDailySpend().costUsd).toBeCloseTo(0.25);
    repo.addSpend(mac.config.maxDailyCostUsd);
    tested = [];
    await v.press('Test it again');
    expect(v.note).toContain('Your limit for today is reached, so nothing was asked.');
    expect(tested).toEqual([]);
  });

  it('counts also what a test cost that failed', async () => {
    answers = () => [{ step: 'failed', words: 'No.', costUsd: 0.1 }];
    await open();
    const v = await openAi(linked(CLOUD, KEY));
    await v.press('Test it again');
    expect(new Repository(mac.db).getDailySpend().costUsd).toBeCloseTo(0.1);
  });

  it('gets no key that was made for something else, and no address of somebody else', async () => {
    const v = await open();
    const at = async (choice: string, typed: Record<string, string>, button = 'Go on') => {
      await v.open(`${mac.page.url}ais/new/c/${choice}`);
      await v.press(button, typed);
      return v.note;
    };
    const codingPlan = ['sk', 'sp', '1234567890'].join('-');
    expect(await at('deepseek', { key: '' })).toBe('It needs a key.');
    expect(await at('qwen', { key: codingPlan })).toBe('This key belongs to a plan that does not allow other programs. Use an ordinary key.');
    expect(v.document.body.innerHTML).not.toContain(codingPlan);
    expect(await at('qwen', { key: KEY, address: 'https://api.example.com/v1' })).toContain('An address of Qwen ends with .maas.aliyuncs.com.');
    expect(await at('ollama', { address: 'https://api.example.com' })).toContain('This address is on the internet and not at your home.');
    expect(await at('other', { address: 'http://api.example.com/v1', key: KEY })).toMatch(/https/);
    expect(await at('ollama', { address: 'http://mini.local:11434', key: KEY })).toContain('This key would travel unprotected.');
    expect(await at('other', { address: 'file:///work' })).not.toBe('');
    expect(whereIs(KEY)).toEqual([]);
  });

  it('gets the words of its own page: where a key comes from, and to whom it goes', async () => {
    const v = await open();
    for (const { key, name, address, keyAt, passesOn, isHome } of KNOWN_AIS.filter((one) => one.address)) {
      await v.open(`${mac.page.url}ais/new/c/${key}`);
      if (isHome) {
        expect(v.text).toContain(name);
        continue;
      }
      expect(v.text).toContain(`It is sent only to ${new URL(address!).hostname}`);
      expect(v.text).toContain(keyAt!.help);
      expect(v.link(`Open ${name} in a new tab`).getAttribute('href')).toBe(keyAt!.link);
      expect(v.text.includes('passes your questions on to other companies.')).toBe(Boolean(passesOn));
      const field = v.document.querySelector<HTMLInputElement>('input[name="key"]')!;
      expect([field.type, field.autocomplete]).toEqual(['password', 'off']);
    }
  });
});

describe('the list to choose from', () => {
  it('has one sentence for each, and says which ones nobody tried', async () => {
    const v = await open();
    await v.press('Link an AI');
    for (const { name, about, isTried } of KNOWN_AIS.filter((one) => one.address)) {
      const row = [...v.document.querySelectorAll('li')].find((li) => li.querySelector('.name')?.textContent?.trim() === name)!;
      expect(row.textContent).toContain(about);
      expect(row.textContent!.includes('Not tried yet by us.')).toBe(!isTried);
    }
    await v.press('Mistral');
    expect(v.title).toBe('Mistral');
    expect(v.document.querySelector<HTMLInputElement>('input[name="address"]')!.value).toBe('https://api.mistral.ai/v1');
  });

  it('is closed when there are enough, also for a page that was open before', async () => {
    const server = await serve(ollama());
    const v = await lookFor(server);
    for (let n = 0; n < MAX_LINKED; n += 1) addLinked(mac.db, { ...STUDY, id: `own:many${String(n).padStart(6, '0')}` as 'own:x', name: `Study ${n}` });
    await v.press('Ollama');
    expect(v.note).toContain(`You can link ${MAX_LINKED} AIs.`);
    await v.open(`${mac.page.url}ais/new`);
    expect(v.note).toContain(`You can link ${MAX_LINKED} AIs.`);
    expect(server.asked.filter(({ what }) => what.includes('/api/tags'))).toEqual([]);
  });
});

describe('a program on a computer at home', () => {
  it('is asked where it usually is, and the page asks for an address only when nobody answers there', async () => {
    // A real LM Studio may be open where the tests run.
    const nobody = await serve(others());
    await nobody.close();
    const lmStudio = KNOWN_AIS.find(({ key }) => key === 'lm-studio') as { address: string };
    const usually = lmStudio.address;
    lmStudio.address = `${nobody.url}/v1`;
    try {
      const v = await open();
      await v.press('Link an AI');
      await v.press('LM Studio');
      expect(v.title).toBe('LM Studio does not answer');
      expect(v.text).toContain('Open LM Studio on this Mac');
      expect(v.text).toContain('On another computer of yours');
    } finally {
      lmStudio.address = usually;
    }
  });

  it('is asked who answers when nobody knows the program', async () => {
    const server = await serve(others(['small-8b']));
    const v = await open();
    await v.press('Link an AI');
    await v.press('Another address');
    await v.press('Go on', { address: server.url });
    expect(v.title).toBe('Who answers there?');
    await v.press('Go on', { answers: 'company' });
    expect(v.note).toBe('Enter the name of the company.');
    await v.press('Go on', { answers: 'itself', company: '' });
    expect(v.title).toBe('Which model?');
    await v.press('Go on', { fast: 'small-8b' });
    await v.press('Link it', { name: 'Shed', choice: 'app' });
    // The help page showed only the first part of its address.
    expect(only()).toMatchObject({ place: 'this-mac', placeName: 'A program on this Mac', address: `${server.url}/v1`, speaks: 'chat', settings: { price: null, context: 8_192 } });
  });

  it('is Ollama also when the owner typed its address by hand', async () => {
    const server = await serve(ollama());
    const v = await open();
    await v.press('Link an AI');
    await v.press('Another address');
    await v.press('Go on', { address: `${server.url}/v1` });
    expect(v.title).toBe('Which model?');
    await v.press('Go on', { fast: 'small:8b' });
    await v.press('Link it', { name: 'Study', choice: 'me' });
    expect(only()).toMatchObject({ choice: 'ollama', speaks: 'ollama', address: server.url });
  });

  it('takes only a model from its list, never one that somebody else answers', async () => {
    const v = await lookFor(await serve(ollama([{ name: 'small:8b' }, { name: 'large:120b-cloud' }])));
    await v.press('Ollama');
    const { origin } = new URL(v.at);
    const headers = { origin, 'content-type': 'application/x-www-form-urlencoded' };
    await send(v.at, { method: 'POST', headers, body: 'fast=large%3A120b-cloud' });
    await v.open(v.at.replace('/model', '/name'));
    expect(v.title).toBe('Which model?');
  });

  it('asks for the name of a model when the program has no list', async () => {
    const v = await open();
    await v.press('Link an AI');
    await v.press('Another address');
    await v.press('Go on', { address: `${(await serve({})).url}/v1` });
    await v.press('Go on', { answers: 'itself' });
    expect(v.text).toContain('does not say which models it has');
    await v.press('Go on', { fast: '<b>x</b>' });
    expect(v.note).toContain('This is not a name of a model.');
    await v.press('Go on', { fast: 'small-8b' });
    expect(v.title).toBe('What do you want to call it?');
  });

  it('takes no key for the name of a model, neither from its list nor from the owner', async () => {
    const v = await open();
    const lead = async (server: Lists): Promise<void> => {
      await v.open(`${mac.page.url}ais/new/c/other`);
      await v.press('Go on', { address: `${server.url}/v1`, key: KEY });
      await v.press('Go on', { answers: 'itself' });
      expect(v.title).toBe('Which model?');
    };
    await lead(await serve(others([KEY, 'small-8b'])));
    expect(v.text).toContain('One model is not shown');
    expect(v.document.documentElement.outerHTML).not.toContain(KEY);
    await lead(await serve({}));
    await v.press('Go on', { fast: KEY });
    expect(v.note).toContain('This is not a name of a model.');
    expect(v.document.documentElement.outerHTML).not.toContain(KEY);
  });

  it('takes no key for a name either, and does not show it again', async () => {
    const v = await open();
    const keyless = (key = KEY): void => {
      expect(v.note).toBe('This looks like the key. It belongs into the field for the key, and not into a name.');
      expect(v.document.documentElement.outerHTML).not.toContain(key);
    };
    await v.open(`${mac.page.url}ais/new/c/other`);
    await v.press('Go on', { address: `${(await serve(others())).url}/v1`, key: KEY });
    // Too long for the name of a company, so only a part of it would be left.
    await v.press('Go on', { answers: 'company', company: `Example ${KEY}` });
    keyless();
    await v.press('Go on', { answers: 'company', company: 'Example' });
    await v.press('Go on', { fast: 'small-8b' });
    await v.press('I do not know it');
    for (const name of [KEY, `My ${KEY}`, KEY.toUpperCase(), [...KEY].join('\u200b')]) {
      await v.press('Link it', { name, choice: 'me' });
      keyless();
    }
    expect(store().all()).toEqual([]);
    await v.press('Link it', { name: 'Shed', choice: 'me' });
    expect(only()).toMatchObject({ name: 'Shed', short: 'shed', placeName: 'Example (through a program on this Mac)' });
    await openAi(only(), '/name');
    await v.press('Save', { name: KEY });
    keyless();
    expect(only().name).toBe('Shed');
    expect(whereIs(KEY)).toEqual([path.join('linked', `${only().id.slice(4)}.json`)]);
    // Its short name would be the key.
    const short = 'made-up-key-2';
    await openAi(linked(CLOUD, short), '/name');
    await v.press('Save', { name: 'Made up key 2' });
    keyless(short);
    await v.press('Save', { name: 'Made up' });
    expect(v.note).toBe('Saved.');
  });

  it('keeps to who answers there once it is linked, also on an old page', async () => {
    const v = await open();
    await v.open(`${mac.page.url}ais/new/c/other`);
    await v.press('Go on', { address: `${(await serve(others())).url}/v1` });
    const old = v.at;
    await v.press('Go on', { answers: 'itself' });
    await v.press('Go on', { fast: 'small-8b' });
    await v.press('Link it', { name: 'Shed', choice: 'app' });
    await v.open(old);
    await v.press('Go on', { answers: 'company', company: 'Example' });
    expect(v.title).toBe('Shed');
    expect(v.note).toContain('Who answers there cannot be changed later.');
    expect(only()).toMatchObject({ place: 'this-mac', isOn: true });
  });

  it('says that others may own the address in another network, and lets the owner decide', async () => {
    await open();
    const v = await openAi(linked(GARAGE), '/name');
    expect(v.text).toContain('This Mac never leaves my home network');
    await v.press('Save', { choice: 'app' });
    expect(v.text).toContain('No, because its address can belong to somebody else in another network');
    await v.press('Name and choice');
    await v.press('Save', { staysHome: true });
    expect(only().settings.staysHome).toBe(true);
    expect(v.text).toContain('Yes, when none of the others can answer');
  });
});

describe('one that is linked', () => {
  it('is switched off and on, renamed, and removed with its key', async () => {
    await open();
    const ai = linked(CLOUD, KEY);
    const v = await mac.visitor.open(`${mac.page.url}ais`);
    expect(v.text).toContain('Cloud Example Switched on');
    await v.press('CE Cloud Example');
    await v.press('Switch it off');
    expect(only().isOn).toBe(false);
    await v.press('Switch it on');
    expect(only().isOn).toBe(true);
    await v.press('Name and choice');
    await v.press('Save', { name: 'Claude' });
    expect(v.note).toContain('This name already means somebody else.');
    await v.press('Save', { name: 'Far away' });
    expect(only()).toMatchObject({ name: 'Far away', short: 'far-away', settings: { earlier: ['cloud-example'] } });
    await v.press('Remove');
    expect(v.text).toContain('Its key is deleted. Answers that are there stay.');
    await v.press('Keep it');
    const memory = new MemoryStore(mac.db);
    memory.save('line-0001', { text: 'Answer in German.', agent: ai.id, basedOn: null });
    await v.press('Remove');
    expect(v.text).toContain('Its key is deleted. 1 thing remembered only for it goes too. Answers that are there stay.');
    await v.press('Keep it');
    memory.save('line-0002', { text: 'Keep it short.', agent: ai.id, basedOn: null });
    memory.save('line-0003', { text: 'Use euros.', agent: null, basedOn: null });
    await v.press('Remove');
    expect(v.text).toContain('2 things remembered only for it go too.');
    await v.press('Remove');
    expect(v.note).toBe('Far away is removed.');
    expect(store().there()).toEqual([]);
    expect(whereIs(KEY)).toEqual([]);
    expect(memory.lines().map(({ text }) => text)).toEqual(['Use euros.']);
    await openAi(ai);
    expect(v.text).toContain('This AI is not there any more.');
  });

  it('keeps its old key and its old model until the new one works', async () => {
    await open();
    const server = await serve(ollama());
    const [cloud, study] = [linked(CLOUD, KEY), linked({ ...STUDY, address: server.url, settings: { ...STUDY.settings, countFactor: 1.7 } })];
    answers = () => [{ step: 'failed', words: 'It did not take this key.' }];
    const v = await openAi(cloud, '/key');
    await v.press('Save and test', { key: 'another-made-up-key' });
    expect(v.note).toContain('It did not take this key. Nothing was changed.');
    expect(permits().read(cloud.id)!.key).toBe(KEY);
    await openAi(study, '/model');
    await v.press('Go on', { fast: 'tiny:1b' });
    expect(v.text).toContain('From now on tiny:1b answers.');
    await v.press('Test it and keep it');
    expect(store().get(study.id)!.settings.models.fast).toBe('small:8b');

    answers = () => [{ step: 'answered' }];
    await openAi(cloud, '/key');
    await v.press('Save and test', { key: 'another-made-up-key' });
    expect(permits().read(cloud.id)!.key).toBe('another-made-up-key');
    await openAi(study, '/model');
    await v.press('Go on', { fast: 'tiny:1b' });
    await v.press('Test it and keep it');
    expect(store().get(study.id)!.settings.models).toEqual({ fast: 'tiny:1b', deep: 'tiny:1b' });
    // Another model counts in its own way.
    expect(store().get(study.id)!.settings.countFactor).toBe(1);
  });

  it('may move to another address of the same place, and never to another place', async () => {
    await open();
    const [first, second] = [await serve(ollama()), await serve(ollama())];
    const [study, cloud, garage] = [linked({ ...STUDY, address: first.url }), linked(CLOUD, KEY), linked(GARAGE)];
    const move = async (ai: LinkedAi, address: string) => {
      await openAi(ai, '/address');
      await mac.visitor.press('Save and test', { address });
      return mac.visitor.note;
    };
    const ANOTHER = 'This is another place. To use it, link it as a new AI.';
    expect(await move(study, 'https://api.example.com/v1')).toContain(ANOTHER);
    expect(await move(cloud, 'https://api.example.net/v1')).toContain(ANOTHER);
    expect(await move(cloud, 'http://127.0.0.1:1234/v1')).toContain(ANOTHER);
    expect(await move(garage, 'https://api.example.com/v1')).toContain(ANOTHER);
    expect(tested).toEqual([]);
    expect(await move(study, second.url)).toContain('Study answers.');
    expect(store().get(study.id)!.address).toBe(second.url);
    expect(permits().read(study.id)!.address).toBe(second.url);
    expect(await move(cloud, 'https://api.example.com/v2')).toContain('Cloud Example answers.');
    expect(permits().read(cloud.id)).toMatchObject({ address: 'https://api.example.com/v2', key: KEY });
  });

  it('is told apart from another program that took its place', async () => {
    await open();
    const v = await openAi(linked({ ...STUDY, address: (await serve(others())).url }));
    await v.press('Test it again');
    expect(v.note).toContain('Another program answers there now');
    expect(tested).toEqual([]);
  });

  it('comes from a backup without its key, and is linked here with a new one', async () => {
    await open();
    const ai = addLinked(mac.db, { ...CLOUD, isOn: false });
    const v = await openAi(ai);
    expect(v.title).toBe('Cloud Example is not linked on this Mac');
    await v.press('Link it here');
    expect(v.text).toContain('It answers at https://api.example.com/v1.');
    await v.press('Link it here', { key: KEY });
    expect(v.title).toBe('Cloud Example is linked');
    expect(permits().read(ai.id)).toEqual({ address: 'https://api.example.com/v1', place: 'company', key: KEY });
  });

  it('says when it needs something from the owner', async () => {
    await open();
    const ai = linked(CLOUD, KEY);
    const repo = new Repository(mac.db);
    const at = (state: 'open_auth' | 'open_quota') =>
      repo.upsertCircuitState({ provider: ai.id, mode: 'linked', state, cooldownUntilMs: null, resetsAtMs: null, consecutiveFailures: 3, lastErrorCode: null } as Parameters<Repository['upsertCircuitState']>[0]);
    at('open_auth');
    expect((await openAi(ai)).text).toContain('Needs a new key');
    at('open_quota');
    expect((await openAi(ai)).text).toContain('Has no credit left');
  });
});

describe('texts of others', () => {
  it('are only shown, and never become a part of the page', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await open();
    answers = () => [{ step: 'failed', words: evil }];
    const v = await openAi(linked({ ...CLOUD, placeName: evil, settings: { ...CLOUD.settings, models: { fast: evil, deep: evil } } }, KEY));
    await v.press('Test it again');
    for (const step of ['', '/name', '/price', '/key', '/address', '/remove', '/linked']) {
      await openAi(only(), step);
      expect(v.document.querySelector('img')).toBeNull();
    }
    const server = await serve(others([evil, 'small-8b']));
    await v.open(`${mac.page.url}ais/new/c/other`);
    await v.press('Go on', { address: `${server.url}/v1` });
    await v.press('Go on', { answers: 'company', company: evil });
    expect(v.document.querySelector('img')).toBeNull();
    expect(v.text).toContain('One model is not shown, because of signs in the name that the app cannot use.');
  });
});

describe('the door of these pages', () => {
  it('is the same as that of the others: a secret address, and forms only from the page itself', async () => {
    await open();
    const ai = linked(STUDY);
    const { origin } = new URL(mac.page.url);
    expect((await send(`${origin}/ais`)).status).toBe(404);
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    for (const at of [`ais/a/${ai.id}/remove`, `ais/a/${ai.id}/off`]) {
      const { status } = await send(mac.page.url + at, { method: 'POST', headers: { ...form, origin: 'https://example.com' } });
      expect(status).toBeGreaterThanOrEqual(400);
    }
    expect(only().isOn).toBe(true);
  });
});
