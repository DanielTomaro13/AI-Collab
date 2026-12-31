import { afterEach, describe, expect, it } from 'vitest';
import { viewOf } from '../src/server/linked/view.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import { ERROR_CODES, getActionHint } from '../src/shared/errors.js';
import {
  LinkedPatchSchema,
  LINKED_STATES,
  calledByAll,
  canLead,
  chosenByItself,
  costWords,
  costsMoney,
  doesTasks,
  goneHealth,
  linkedHealth,
  mentionsOf,
  moneyWords,
  readRunLinked,
  shortWhere,
  stateWords,
  timeWords,
  whereWords,
  type LinkedState,
  type LinkedView,
} from '../src/shared/linked.js';
import { mentionInstead, parseMentions, splitMentions } from '../src/shared/mentions.js';
import { describeNoneReady, describeNotReady, isSetUp, whyNotReady, whyNotThere } from '../src/shared/readiness.js';
import { ProviderIdSchema, isAgentId, isBuiltIn, type BuiltInId, type ProviderHealth } from '../src/shared/types.js';
import { askedAgents } from '../src/shared/waiting.js';
import { agentName, linkedLook, promptName, setLinkedNames } from '../src/shared/wording.js';
import { CLOUD, GARAGE, STUDY, linkedAi, type LinkedInput } from './linked-harness.js';

const ais = [STUDY, GARAGE, CLOUD].reduce<LinkedAi[]>((all, input) => [...all, linkedAi(input, all)], []);
const [study, garage, cloud] = ais as [LinkedAi, LinkedAi, LinkedAi];
const viewed = (ai: LinkedAi, state: LinkedState = 'ready', more: Partial<LinkedView> = {}): LinkedView => ({
  ...viewOf(ai, { state }, ais, 24_000),
  ...more,
});
const healthOf = (ai: LinkedAi, state: LinkedState = 'ready', more: Partial<LinkedView> = {}) => linkedHealth(viewed(ai, state, more));
const four = (provider: BuiltInId, more: Partial<ProviderHealth> = {}): ProviderHealth => ({
  provider,
  enabled: true,
  transport: 'cli-oneshot',
  ready: true,
  authStatus: 'ok',
  circuitState: 'closed',
  resetsAtMs: null,
  cooldownUntilMs: null,
  hasApiFallback: false,
  capabilities: { supportsImages: false, supportsJsonSchema: false, models: { fast: 'a', deep: 'b' } },
  lastCheckedAt: 0,
  ...more,
});
const idsOf = (healths: readonly ProviderHealth[]) => healths.map(({ provider }) => provider);

setLinkedNames(ais);
afterEach(() => setLinkedNames(ais));

describe('ids of agents', () => {
  it('are the four and those that were linked', () => {
    for (const id of ['claude', 'codex', 'own:study00001']) {
      expect(ProviderIdSchema.safeParse(id).success, id).toBe(true);
      expect(isAgentId(id), id).toBe(true);
    }
    for (const id of ['own:short', 'own:Study00001', 'own:study000011', 'own:study0000/', 'mistral', 'constructor', '']) {
      expect(ProviderIdSchema.safeParse(id).success, id).toBe(false);
      expect(isAgentId(id), id).toBe(false);
    }
    expect(isBuiltIn('own:study00001')).toBe(false);
  });

  it('have a name for people and one for prompts, and an id never gets into a prompt', () => {
    expect(agentName('own:study00001')).toBe('Study');
    expect(promptName('own:cloud00001')).toBe('cloud-example');
    expect(promptName('claude')).toBe('claude');
    expect(agentName('own:nobody0001')).toBe('An AI that is not linked here');
    expect(promptName('own:nobody0001')).toBe('another-ai');
    expect(promptName('proposal_A')).toBe('proposal_A');
    expect(linkedLook('own:cloud00001')).toMatchObject({ letters: 'CE' });
  });
});

describe('a linked AI among the four', () => {
  it('is ready also while its computer does not answer, because that may wake up', () => {
    const ready = LINKED_STATES.filter((state) => healthOf(study, state).ready);
    expect(ready).toEqual(['ready', 'away']);
    expect(whyNotReady(healthOf(study, 'away'))).toBeNull();
    expect(whyNotThere(healthOf(study, 'away'))).toEqual({ why: 'away' });
  });

  it('says why it cannot answer', () => {
    const why = (state: LinkedState) => {
      const reason = whyNotReady(healthOf(cloud, state));
      return reason && describeNotReady({ agent: cloud.id, ...reason });
    };
    expect(why('off')).toBe('Cloud Example is switched off');
    expect(why('not_here')).toBe('Cloud Example is not linked on this Mac');
    expect(why('key')).toBe('Cloud Example needs a new key');
    expect(why('no_credit')).toBe('Cloud Example has no credit left');
    expect(why('rest')).toBe('Cloud Example takes a short break');
    expect(whyNotReady(goneHealth('own:nobody0001'))).toEqual({ why: 'gone' });
    expect(isSetUp(goneHealth('own:nobody0001'))).toBe(false);
    expect(isSetUp(healthOf(cloud, 'off'))).toBe(false);
    expect(isSetUp(healthOf(cloud, 'key'))).toBe(true);
  });

  it('gives the way back that fits when nobody can answer', () => {
    const missing = four('claude', { ready: false, authStatus: 'missing' });
    expect(describeNoneReady([missing])).toBe(
      'On your Mac, sign in to Claude, Antigravity, Grok or ChatGPT, or link another AI with `npm run ais`.',
    );
    expect(describeNoneReady([missing, healthOf(cloud, 'key')])).toMatch(/Enter a new key for Cloud Example .*npm run ais/);
    expect(describeNoneReady([missing, healthOf(cloud, 'no_credit')])).toMatch(/Top up your account with Cloud Example/);
    // An empty account does not fill itself, whenever the app tries it again.
    expect(describeNoneReady([missing, { ...healthOf(cloud, 'no_credit'), linked: { ...healthOf(cloud, 'no_credit').linked!, untilMs: Date.now() + 900_000 } }])).toMatch(/^Top up/);
    expect(describeNoneReady([missing, healthOf(study, 'off')])).toMatch(/Switch on Study under Your AIs/);
  });

  it('gets hints that name neither a program nor a setting of the four', () => {
    for (const code of Object.values(ERROR_CODES)) {
      const hint = getActionHint(code, study.id);
      expect(hint, code).not.toMatch(/\.env|CLI|claude|agy|grok|codex|login/i);
    }
  });
});

describe('whom the app takes by itself', () => {
  const allReady = [four('claude'), healthOf(study), healthOf(garage), healthOf(cloud)];

  it('is one of the four as long as one can answer', () => {
    expect(idsOf(chosenByItself(allReady, 'auto'))).toEqual(['claude']);
    expect(idsOf(chosenByItself([four('claude', { ready: false }), healthOf(study)], 'auto'))).toEqual([study.id]);
  });

  it('is then an own computer, and a company only when there is none and only as a choice', () => {
    const linked = allReady.slice(1);
    expect(idsOf(chosenByItself(linked, 'auto'))).toEqual([study.id]);
    expect(idsOf(chosenByItself([healthOf(cloud)], 'auto'))).toEqual([cloud.id]);
    expect(chosenByItself([healthOf(cloud)], 'stand-in')).toEqual([]);
  });

  it('is never one that the owner wants to choose himself, or whose computer does not answer', () => {
    expect(chosenByItself([healthOf(study, 'ready', { byItself: false })], 'auto')).toEqual([]);
    expect(chosenByItself([healthOf(study, 'away')], 'auto')).toEqual([]);
    expect(idsOf(chosenByItself([healthOf(study, 'away'), healthOf(cloud)], 'auto'))).toEqual([cloud.id]);
  });

  it('is never a computer whose address may belong to another one in another network', () => {
    expect(viewed(garage).onlyByHand).toBe(true);
    expect(chosenByItself([healthOf(garage, 'ready', { byItself: true })], 'auto')).toEqual([]);
    expect(calledByAll([healthOf(garage), healthOf(study), healthOf(cloud), healthOf(study, 'away')])).toHaveLength(1);
    expect([study, garage, cloud].map((ai) => doesTasks(viewed(ai)))).toEqual([true, false, false]);
    const home: LinkedInput = { ...GARAGE, settings: { ...GARAGE.settings, staysHome: true } };
    expect(viewOf(linkedAi(home), { state: 'ready' }, [], 24_000).onlyByHand).toBe(false);
  });

  it('knows who costs money and who may divide the work', () => {
    expect([four('claude'), four('grok', { transport: 'api' }), healthOf(study), healthOf(cloud)].map(costsMoney)).toEqual([
      false,
      true,
      false,
      true,
    ]);
    expect([four('claude'), healthOf(study), healthOf(cloud)].map(canLead)).toEqual([true, false, true]);
  });
});

describe('@ and a linked AI', () => {
  const linked = mentionsOf(
    [
      { id: study.id, short: 'study' },
      { id: garage.id, short: 'study-room', earlier: ['garage', 'study'] },
    ],
    [{ id: cloud.id, short: 'cloud' }, { id: 'own:older00001', short: 'garage' }],
  );

  it('calls it by its short name, the longest first, and by an earlier one while nobody else has it', () => {
    const asked = (text: string) => parseMentions(text, linked).mentionedAgents;
    expect(asked('@study what now?')).toEqual([study.id]);
    expect(asked('@Study-Room, what now?')).toEqual([garage.id]);
    expect(asked('(@garage) and @claude')).toEqual([garage.id, 'claude']);
    expect(asked('@cloud what now?')).toEqual([cloud.id]);
    expect(asked('@study-rooms what now?')).toBeNull();
    expect(asked('me@study.example and `@study`')).toBeNull();
    // The long s of old print counts as an s for the expression.
    expect(asked('@\u017ftudy what now?')).toBeNull();
  });

  it('leaves everything as it was where nothing is linked', () => {
    for (const text of ['@claude-mini hi', '@all hi', '@chatgpt’s idea', '@study hi']) {
      expect(parseMentions(text)).toEqual(parseMentions(text, []));
    }
    expect(parseMentions('@claude-mini hi').mentionedAgents).toEqual(['claude']);
    expect(parseMentions('@claude-mini hi', [{ id: study.id, short: 'claude-mini' }]).mentionedAgents).toEqual([study.id]);
    expect(parseMentions('@all hi', linked)).toMatchObject({ hadAll: true, mentionedAgents: ['antigravity', 'claude', 'grok', 'codex'] });
  });

  it('is found at the beginning, and changed for somebody else', () => {
    expect(splitMentions('@study and @claude: compare', linked)).toEqual({ agents: [study.id, 'claude'], words: 'compare' });
    expect(mentionInstead('@study and what does @cloud say', 'claude', linked)).toBe('@claude and what does say');
    expect(askedAgents({ content: '@study go', routing: 'auto' }, linked)).toEqual([study.id]);
  });
});

describe('words about a linked AI', () => {
  it('say where it is', () => {
    expect(ais.map(whereWords)).toEqual([
      'On this Mac',
      'On another computer of yours (mini.local)',
      'Cloud Example (api.example.com)',
    ]);
    expect(ais.map(shortWhere)).toEqual(['this Mac', 'your computer', 'Cloud Example']);
    for (const state of LINKED_STATES) expect(stateWords({ state })).toMatch(/^[A-Z]/);
  });

  it('say what it costs', () => {
    expect([0, 0.0004, 0.003, 0.01, 0.234, 1.2].map(moneyWords)).toEqual([
      'nothing',
      'less than 0.1 cents',
      '0.3 cents',
      '1 cent',
      '23 cents',
      '$1.20',
    ]);
    expect(costWords(viewed(study))).toBe('Costs nothing');
    expect(costWords(viewed(cloud))).toMatch(/^A usual answer costs about 0\.4 cents, with Deep about 1\.8 cents \(prices of /);
    expect(costWords({ price: { fast: 0.0004, deep: 0.01, asOf: 0 } })).toMatch(/^A usual answer costs less than 0\.1 cents, with Deep about 1 cent /);
    expect(costWords({ price: { fast: 0, deep: 0.01, asOf: 0 } })).toMatch(/^A usual answer costs nothing, with Deep about 1 cent /);
    expect(costWords({ price: 'unknown' })).toBe('Price not known');
  });

  it('say how long it takes, one after the other on one computer', () => {
    const speed = { reads: 100, writes: 10 };
    const first = viewed(study, 'ready', { speed });
    const second = viewed(study, 'ready', { id: 'own:second0001', speed, sharesWith: [study.id] });
    const third = viewed(garage, 'ready', { speed });
    expect(timeWords([first])).toBe('A long answer takes about 3 minutes on this Mac.');
    expect(timeWords([third])).toBe('A long answer takes about 3 minutes on your computer.');
    expect(timeWords([{ ...first, sharesWith: [second.id] }, second])).toBe('2 long answers, one after the other, take about 6 minutes.');
    expect(timeWords([viewed(study), viewed(cloud)])).toBeNull();
    expect(timeWords([viewed(study, 'ready', { speed: { reads: 2_000, writes: 60 } })])).toBeNull();
  });
});

it('lets a phone change nothing but the switch', () => {
  expect(LinkedPatchSchema.safeParse({ isOn: true }).success).toBe(true);
  for (const body of [{}, { isOn: true, address: 'http://127.0.0.1:1' }, { byItself: true }, { isOn: 'yes' }]) {
    expect(LinkedPatchSchema.safeParse(body).success).toBe(false);
  }
});

it('reads what a run keeps about where it went, also from older runs', () => {
  expect(readRunLinked(null)).toEqual({});
  expect(readRunLinked({ configSnapshot: {} })).toEqual({});
});
