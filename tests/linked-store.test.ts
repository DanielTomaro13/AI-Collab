import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeOut } from '../src/server/connections/keys.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { assertCalled, assertLinked } from '../src/server/linked/check.js';
import { roomFor, tokensOf } from '../src/server/linked/fit.js';
import { ADDRESS_BUTTONS, KNOWN_AIS, knownAi } from '../src/server/linked/known-ais.js';
import { openLink } from '../src/server/linked/link.js';
import { priceFor } from '../src/server/linked/money.js';
import {
  cleanName,
  colourFor,
  lettersOf,
  nameOfModel,
  nameProblem,
  newLinkedId,
  shortFor,
} from '../src/server/linked/names.js';
import { readAddress } from '../src/server/linked/place.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { viewOf } from '../src/server/linked/view.js';
import { SpendSoFar } from '../src/server/orchestrator/spend.js';
import { ProviderIdSchema, type LinkedId } from '../src/shared/types.js';
import { agentName, setLinkedNames } from '../src/shared/wording.js';
import { CLOUD, GARAGE, STUDY, addLinked, linkedAi, noLinked, removeLinked } from './linked-harness.js';

let dir: string;
let db: DbClient;
let store: LinkedStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-linked-'));
  db = new DbClient(path.join(dir, 'test.db'));
  store = new LinkedStore(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const STUDY_ID = STUDY.id!;

it.each([
  ['qwen3:8b', 'Qwen3'],
  ['gemma4:e2b', 'Gemma4'],
  ['someone/qwen3-coder-30b-a3b-instruct-GGUF:Q4_K_M', 'Qwen3-Coder'],
  ['qwen3-0.6b-q4.gguf', 'Qwen3'],
  ['Meta-Llama-3.1-8B-Instruct', 'Meta-Llama-3.1'],
  ['mistral-small-latest', 'Mistral-Small-Latest'],
  ['tiny_talk.Q4_K_M.gguf', 'Tiny talk'],
  ['a-model-with-a-very-long-name-and-no-size', 'A-Model-With-A-Very-Long'],
  ['averylongwordwithoutanyplacetocutit', 'Averylongwordwithoutanyp'],
  ['8b', '8b'],
  ['', ''],
])('makes a name of the model %s', (model, name) => {
  expect(nameOfModel(model)).toBe(name);
  if (name) expect(nameProblem(name, [])).toBeNull();
});

describe('the rows of linked AIs', () => {
  it('come back as they were written, oldest first', () => {
    expect(store.all()).toEqual([]);
    const written = [STUDY, GARAGE, CLOUD].map((input) => addLinked(db, input));
    expect(store.all()).toEqual(written);
    expect(store.get(STUDY_ID)).toEqual(written[0]);
    expect(store.get('claude')).toBeNull();
  });

  it('take a setting that a newer version added from the start', () => {
    addLinked(db);
    db.run("UPDATE linked_ais SET settings_json = '{}'");
    expect(store.get(STUDY_ID)!.settings).toMatchObject({ staysHome: false, mayLead: false, countFactor: 1, testedAt: null });
  });

  it('keep the name of a removed one, and give nobody its name for @', () => {
    addLinked(db);
    removeLinked(db, STUDY_ID);
    expect(store.there()).toEqual([]);
    expect(store.get(STUDY_ID)).toMatchObject({ name: 'Study', address: null, isOn: false });
    expect(agentName(STUDY_ID)).toBe('Study');
    expect(store.mentions()).toEqual([{ id: STUDY_ID, short: 'study' }]);
    expect(addLinked(db, { ...STUDY, id: newLinkedId() }).short).toBe('study-2');
  });

  it('allow a name only once, whatever its letters', () => {
    addLinked(db);
    expect(() => addLinked(db, { ...CLOUD, name: 'STUDY' })).toThrow(/UNIQUE/);
    expect(() => addLinked(db, { ...CLOUD, id: 'own:short' as LinkedId })).toThrow(/CHECK/);
  });

  it('are switched on only after a test, and only while they are linked', () => {
    addLinked(db, { ...STUDY, isOn: false, settings: { ...STUDY.settings, testedAt: null } });
    expect(() => store.setOn(STUDY_ID, true)).toThrow(/was not tested yet/);
    expect(store.setOn(STUDY_ID, false).isOn).toBe(false);
    db.run("UPDATE linked_ais SET settings_json = json_set(settings_json, '$.testedAt', 5)");
    expect(store.setOn(STUDY_ID, true).isOn).toBe(true);
    removeLinked(db, STUDY_ID);
    expect(() => store.setOn(STUDY_ID, true)).toThrow(/not linked any more/);
  });

  it('keep the correction of the count within reason', () => {
    addLinked(db);
    const learned = (factor: number) => {
      store.learnFactor(STUDY_ID, factor);
      return store.get(STUDY_ID)!.settings.countFactor;
    };
    expect([1.3, 90, 0.001, NaN].map(learned)).toEqual([1.3, 2.5, 0.2, 0.2]);
  });
});

describe('names', () => {
  it('are read as typed, and refused when they mean somebody else', () => {
    expect(cleanName('  Qwen\n at  home ')).toBe('Qwen at home');
    for (const good of ['Qwen at home', 'Büro', 'GLM-4.6 (lokal)', '文心']) expect(nameProblem(good, []), good).toBeNull();
    for (const bad of ['', '...', 'Claude', 'chatgpt', 'all', 'You', 'a<b', '`x`', 'x'.repeat(25)]) {
      expect(nameProblem(bad, []), bad).toMatch(/\.$/);
    }
    expect(nameProblem('study', ['Study'])).toMatch(/already/);
  });

  it('make a word for @ that nobody had before and that calls nobody else', () => {
    expect(shortFor('Qwen at home', [])).toBe('qwen-at-home');
    expect(shortFor('Büro', ['buro'])).toBe('buro-2');
    expect(shortFor('Claude mini', [])).toBe('my-claude-mini');
    expect(shortFor('All in one', [])).toBe('my-all-in-one');
    expect(shortFor('文心', [])).toBe('ai');
    const long = shortFor('A name that is very long', []);
    expect(shortFor('A name that is very long', [long])).toMatch(/^[a-z][a-z0-9-]{0,17}-2$/);
  });

  it('make letters and a colour for the mark', () => {
    expect(['DeepSeek', 'Qwen at home', 'Study', '文心'].map(lettersOf)).toEqual(['DS', 'QA', 'St', '文心']);
    expect([colourFor([]), colourFor([1]), colourFor([1, 2, 3, 1])]).toEqual([1, 2, 2]);
    expect(ProviderIdSchema.safeParse(newLinkedId()).success).toBe(true);
  });
});

describe('what a device may know', () => {
  it('has no address, no port and nothing that comes near a key', () => {
    const rows = [STUDY, GARAGE, CLOUD].map((input) => addLinked(db, input));
    const views = rows.map((ai) => viewOf(ai, { state: 'ready' }, rows, 24_000));
    expect(JSON.stringify(views)).not.toMatch(/https?:|11434|8080|address|\/v1/);
    expect(views.map(({ pages, worksInTeams, canLead }) => [pages, worksInTeams, canLead])).toEqual([
      [12, true, false],
      [6, true, false],
      [27, true, true],
    ]);
  });

  it('names no more pages than the app gives to anybody', () => {
    const roomy = addLinked(db, { ...STUDY, id: 'own:roomy00001' as LinkedId, name: 'Roomy', settings: { ...STUDY.settings, context: 262_144 } });
    expect(viewOf(roomy, { state: 'ready' }, [roomy], 24_000).pages).toBe(27);
  });

  it('says who shares a computer, and never that two companies do', () => {
    const second = { ...STUDY, id: 'own:second0001' as LinkedId, name: 'Second' };
    const rows = [STUDY, second, CLOUD, { ...CLOUD, id: 'own:cloud00002' as LinkedId, name: 'Other' }].map((input) =>
      addLinked(db, input),
    );
    const sharing = rows.map((ai) => viewOf(ai, { state: 'ready' }, rows, 24_000).sharesWith);
    expect(sharing).toEqual([['own:second0001'], [STUDY_ID], [], []]);
  });
});

describe('until linked AIs can be asked', () => {
  it('opens no way to an address', () => {
    addLinked(db);
    addLinked(db, { ...CLOUD, isOn: false });
    const deps = { db, dataDir: dir };
    expect(openLink(deps, STUDY_ID)).toEqual({ why: 'not_here' });
    expect(openLink(deps, CLOUD.id!)).toEqual({ why: 'off' });
    expect(openLink(deps, 'own:nobody0001')).toEqual({ why: 'gone' });
    expect(openLink(deps, 'claude')).toEqual({ why: 'gone' });
  });

  it('knows the plain kinds of addresses', () => {
    expect(readAddress(' localhost:11434/ ')).toEqual({ address: 'http://127.0.0.1:11434', place: 'this-mac', host: '127.0.0.1' });
    expect(readAddress('mini.local:8080/v1').place).toBe('own-network');
    expect(readAddress('api.example.com/v1')).toMatchObject({ address: 'https://api.example.com/v1', place: 'company' });
    expect(() => readAddress('http://api.example.com')).toThrow(/https/);
    expect(() => readAddress('https://me:secret@api.example.com')).toThrow(/login/);
  });

  it('counts tokens on the careful side, and a price that is not known as a high one', () => {
    expect(tokensOf('a'.repeat(100))).toBe(27);
    expect(tokensOf('海'.repeat(100))).toBe(110);
    expect(roomFor(linkedAi(STUDY), 'fast', 24_000)).toBe(11_059);
    expect(roomFor(linkedAi(STUDY), 'deep', 24_000)).toBe(7_372);
    expect(roomFor(linkedAi(CLOUD), 'fast', 24_000)).toBe(24_000);
    expect(priceFor(linkedAi(STUDY), 'fast')).toBeNull();
    expect(priceFor(linkedAi(CLOUD), 'deep')).toEqual({ in: 2, out: 8, isAssumed: false });
    expect(priceFor(linkedAi({ ...CLOUD, settings: { price: null } }), 'fast')).toEqual({ in: 15, out: 75, isAssumed: true });
  });

  it('has the ready choices, all with an address that leads where it says', () => {
    expect(KNOWN_AIS.map(({ key }) => key)).toEqual([
      'ollama',
      'lm-studio',
      'llama-cpp',
      'deepseek',
      'qwen',
      'hugging-face',
      'openrouter',
      'other',
    ]);
    expect(knownAi('nothing-like-it')?.key ?? 'other').toBe('other');
    const buttons = ADDRESS_BUTTONS.map(({ address }) => readAddress(address));
    expect(buttons.map(({ place }) => place)).toEqual(ADDRESS_BUTTONS.map(() => 'company'));
  });
});

describe('ids of AIs that are not linked', () => {
  const adapters = {
    ...noLinked(),
    has: (id: string) => !id.startsWith('own:') || id === STUDY_ID,
    linkedOf: (id: string) => (id === STUDY_ID ? linkedAi({ ...STUDY, isOn: false }) : null),
  };

  it('are refused in words, before anybody is asked', () => {
    expect(() => assertLinked(adapters, ['claude', STUDY_ID, null, undefined])).not.toThrow();
    expect(() => assertLinked(adapters, ['own:nobody0001'], 'Nobody was asked.')).toThrow(
      'This AI is not linked any more. Nobody was asked.',
    );
  });

  it('and one that is off is not answered for by somebody else', () => {
    setLinkedNames([linkedAi(STUDY)]);
    expect(() => assertCalled(adapters, null)).not.toThrow();
    expect(() => assertCalled(adapters, ['claude'])).not.toThrow();
    expect(() => assertCalled(adapters, ['claude', STUDY_ID])).toThrow('Study is switched off. Nobody was asked.');
  });
});

describe('around it', () => {
  it('counts no sum of money that is none', () => {
    const repo = new Repository(db, dir);
    repo.addSpend(0.5);
    for (const odd of [Infinity, -1, NaN]) expect(repo.addSpend(odd).costUsd).toBe(0.5);
    expect(repo.addSpend(0.25).costUsd).toBe(0.75);
    for (const odd of [Infinity, -1, NaN]) repo.takeBackSpend(odd, repo.getDailySpend().dayUtc);
    expect(repo.getDailySpend().costUsd).toBe(0.75);
    repo.takeBackSpend(0.5, repo.getDailySpend().dayUtc);
    expect(repo.getDailySpend().costUsd).toBe(0.25);
    repo.takeBackSpend(1, repo.getDailySpend().dayUtc);
    expect(repo.getDailySpend().costUsd).toBe(0);
  });

  it('counts what an answer costs on the day on which it began, and a disk that is full does not end it', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 30, 23, 59, 55) });
    try {
      const repo = new Repository(db, dir);
      const sums = () => ['2026-12-30', '2026-12-31'].map((day) => repo.getDailySpend(day).costUsd);
      const spend = new SpendSoFar(repo);
      spend.add(0.5);
      vi.setSystemTime(Date.now() + 10_000);
      const full = vi.spyOn(repo, 'addSpend').mockImplementationOnce(() => {
        throw new Error('database or disk is full');
      });
      spend.add(0.75);
      expect(full).toHaveBeenCalledOnce();
      expect(sums()).toEqual([0.5, 0]);
      spend.close(1);
      expect(sums()).toEqual([1, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a key out of a text in the forms in which it comes back', () => {
    const key = 'sk-test/0123456789+abc';
    const said = `${key} ${encodeURIComponent(key)} ${Buffer.from(`Bearer ${key}`).toString('base64')} ${key.toUpperCase()}`;
    const left = takeOut([key], said);
    expect(left).not.toMatch(/0123456789/);
    expect(left).toContain('[REDACTED]');
    expect(takeOut(['short'], 'a short word')).toBe('a short word');
  });
});
