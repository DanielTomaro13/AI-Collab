// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { LibraryEntry, Wish } from '../src/shared/library.js';
import { linkedHealth, type LinkedState, type LinkedView } from '../src/shared/linked.js';
import type { ToolCallView } from '../src/shared/connections.js';
import type { UsageOverview } from '../src/shared/usage.js';
import type { Who } from '../src/shared/workflows.js';
import { PROVIDER_IDS, type LinkedId, type MessageRecord, type ProviderHealth, type ProviderId, type RunRecord } from '../src/shared/types.js';
import { describeNoneReady } from '../src/shared/readiness.js';
import { agentName, setLinkedNames } from '../src/shared/wording.js';
import { wordsFor, type Reason } from '../src/server/linked/problems.js';
import { viewOf } from '../src/server/linked/view.js';
import { AgentPickerBar } from '../src/web/components/AgentPickerBar.js';
import { BeforeSending } from '../src/web/components/BeforeSending.js';
import { ScheduleForm } from '../src/web/components/schedules/ScheduleForm.js';
import { ChosenLine } from '../src/web/components/library/ChosenLine.js';
import { ReadyCards } from '../src/web/components/library/ReadyCards.js';
import { describeCast } from '../src/web/lib/library.js';
import { CouncilTurnView } from '../src/web/components/CouncilTurnView.js';
import { AddAnAi } from '../src/web/components/ais/AddAnAi.js';
import { LinkedSwitch } from '../src/web/components/LinkedAis.js';
import { LinkedOfTurn, MessageCard, NotesOfAnswers } from '../src/web/components/MessageCard.js';
import { ParallelTurnView } from '../src/web/components/ParallelTurnView.js';
import { ProviderReconnect } from '../src/web/components/ProviderReconnect.js';
import { RoutingBadge } from '../src/web/components/RoutingBadge.js';
import { NEW_CONVERSATION, describeAgentAccess } from '../src/web/lib/access.js';
import { aiLine, listAis } from '../src/web/lib/ais.js';
import {
  countTeam,
  describeFailure,
  failureDetail,
  getProviderChipBadge,
  listAvailableAgents,
  listByItself,
  listReadyProviders,
  noReadyProviders,
  selectDefaultAgentsFromHealth,
  usableAgents,
  waitsFor,
} from '../src/web/lib/format.js';
import {
  canAskNow,
  companiesAmong,
  hasNoPrice,
  hintFor,
  inPicker,
  keepNames,
  keepRunNames,
  mentionsHere,
  namesToKeep,
  notLinked,
  notesOf,
  pickerWords,
  readProviders,
  sayBefore,
  sayBesideAsk,
  sayFilesAsText,
  sayMissed,
  sayMoney,
  sayNobodyReady,
  sayNotLinked,
  sayPlace,
  sayPlaceAndMoney,
  sayWhereTo,
  whereItWas,
  whoIsCalled,
  whyNobodyByItself,
  withLinkedView,
  withNote,
} from '../src/web/lib/linked.js';
import { describeAbsent } from '../src/web/lib/saved-teams.js';
import { barredAgents, missingNeed, newTask, sayBarred, whoeverHasRoom } from '../src/web/lib/schedule-draft.js';
import { sayWhatWillHappen } from '../src/web/lib/schedule-words.js';
import { agentsAtLimit } from '../src/web/lib/waiting.js';
import { describeRows } from '../src/web/lib/work.js';
import { castNow } from '../src/web/lib/workflows.js';
import { tellApart } from '../src/web/lib/tell-apart.js';
import { warningsOf } from '../src/web/lib/tool-calls.js';
import { CLOUD, FREE, GARAGE, STUDY, linkedAi, type LinkedInput } from './linked-harness.js';

const STUDY_ID = STUDY.id as LinkedId;
const GARAGE_ID = GARAGE.id as LinkedId;
const CLOUD_ID = CLOUD.id as LinkedId;
/** On the same computer as Study, slow, and only by hand. */
const SLOW: LinkedInput = {
  id: 'own:slow000001',
  name: 'Slow',
  byItself: false,
  settings: { models: { fast: 'big:70b', deep: 'big:70b' }, context: 32_768, speed: { reads: 60, writes: 9 } },
};
/** Its context is too small for teamwork. */
const SMALL: LinkedInput = { id: 'own:small00001', name: 'Small', address: 'http://127.0.0.1:1234', settings: { context: 4_096 } };

/** What the Mac says about them, all ready. */
function views(inputs: LinkedInput[]): LinkedView[] {
  const ais = inputs.map((input) => linkedAi(input));
  return ais.map((ai) => viewOf(ai, { state: 'ready' }, ais, 50_000));
}
const viewsWith = (input: LinkedInput, news: Partial<LinkedView>): LinkedView[] =>
  views([input]).map((view) => ({ ...view, ...news }));

const healthOf = (provider: ProviderId, news: Partial<ProviderHealth> = {}): ProviderHealth =>
  ({ provider, enabled: true, ready: true, authStatus: 'ok', transport: 'cli-oneshot', circuitState: 'closed', ...news }) as ProviderHealth;
const THE_FOUR = PROVIDER_IDS.map((id) => healthOf(id));
const NOBODY = PROVIDER_IDS.map((id) => healthOf(id, { ready: false, authStatus: 'missing' }));

const mac = (ais: LinkedView[], four = THE_FOUR): ProviderHealth[] =>
  readProviders({ providers: four, linked: { ais, gone: [] } });
const inState = (input: LinkedInput, state: LinkedState): ProviderHealth[] => mac(viewsWith(input, { state }));

beforeEach(() => {
  // Names are kept for as long as the page is open. A test must not live from those of another one.
  setLinkedNames([STUDY, GARAGE, CLOUD, SLOW, SMALL].map(({ id }) => ({ id: id as LinkedId, name: 'forgotten', short: 'x' })));
});

describe('without a linked AI', () => {
  it('nothing is said and nobody is added', () => {
    for (const providers of [readProviders({ providers: THE_FOUR }), readProviders({ providers: THE_FOUR, linked: { ais: [], gone: [] } })]) {
      expect(providers).toEqual(THE_FOUR);
      expect(inPicker(['claude'], providers)).toEqual([...PROVIDER_IDS]);
      expect(sayBefore({ intent: 'team', agents: ['claude', 'grok'] }, providers)).toBeNull();
      expect(sayBesideAsk(['claude', 'grok'], providers)).toBeNull();
      expect(whyNobodyByItself(providers)).toBeNull();
      expect(sayNotLinked(['claude'], providers)).toBeNull();
      expect(mentionsHere(providers)).toEqual([]);
    }
    expect(whyNobodyByItself(NOBODY)).toBeNull();
    expect(pickerWords('claude', THE_FOUR)).toBeNull();
    expect(sayMoney('claude', THE_FOUR, null)).toBeNull();
    expect(sayWhereTo('claude', THE_FOUR)).toBeNull();
  });

  it('the list of all AIs has one quiet line with the command for the Mac', () => {
    const html = renderToStaticMarkup(createElement(AddAnAi, { providers: THE_FOUR, isFirst: false }));
    expect(html).toMatch(/^<details(?! open)/);
    expect(html).toContain('Another AI');
    expect(html).toContain('npm run ais');
    expect(html).not.toContain('switch');
  });
});

describe('the names', () => {
  it('stay for the past when an AI is removed, and can be read without a connection', () => {
    const [view] = views([STUDY]);
    const providers = readProviders({ providers: THE_FOUR, linked: { ais: views([GARAGE]), gone: [view!] } });
    expect(agentName(STUDY_ID)).toBe('Study');
    expect(listAvailableAgents(providers)).toEqual([...PROVIDER_IDS, GARAGE_ID]);
    expect(namesToKeep(providers).map(({ name }) => name).sort()).toEqual(['Garage', 'Study']);
  });

  it('come from the device or from an old question only where the Mac has not told a newer one', () => {
    keepNames([{ id: 'own:kept000001', name: 'Kept', short: 'kept' }]);
    expect(agentName('own:kept000001')).toBe('Kept');
    keepRunNames([
      { configSnapshot: { linked: { 'own:kept000001': { name: 'Older', short: 'older' }, 'own:past000001': { name: 'Past', short: 'past' } } } },
    ]);
    expect(agentName('own:kept000001')).toBe('Kept');
    expect(agentName('own:past000001')).toBe('Past');
  });

  it.each(['Claude', '\u0421laude', 'CIaude', 'C l a u d e', 'gr0k', 'Grok.', 'Cha\u0442GPT', 'Ant\u0131gravity', 'Cl\u00e1ude', 'My Claude', 'Grok 4 Fast', 'Groq'])(
    'that look like one of the four get a word more: %s',
    (name) => expect(tellApart({ id: STUDY_ID, name, short: 'x' }).name).toBe(`${name} (linked)`),
  );

  it.each(['Study', 'Gork', 'Claude (linked)', 'Клод', '小書房'])('of others stay as they are: %s', (name) =>
    expect(tellApart({ id: STUDY_ID, name, short: 'x' }).name).toBe(name),
  );

  it('written from right to left keep to themselves, however often they pass by', () => {
    const once = tellApart({ id: STUDY_ID, name: 'مكتبة البيت', short: 'ai' });
    expect(once.name).toBe('\u2068مكتبة البيت\u2069');
    expect(tellApart(once)).toEqual(once);
  });

  it('are changed everywhere: in the list, and in the news about one', () => {
    const [view] = views([{ ...STUDY, name: 'Claude' }]);
    expect(mac([view!]).at(-1)!.linked!.name).toBe('Claude (linked)');
    expect(agentName(STUDY_ID)).toBe('Claude (linked)');
    expect(withLinkedView(THE_FOUR, view!).at(-1)!.linked!.name).toBe('Claude (linked)');
  });
});

describe('the news about one', () => {
  it('takes the place of what was known, or comes behind the others', () => {
    const providers = mac(views([STUDY, GARAGE]));
    const [garage] = viewsWith(GARAGE, { state: 'off', isOn: false });
    const now = withLinkedView(providers, garage!);
    expect(now.map(({ provider }) => provider)).toEqual(providers.map(({ provider }) => provider));
    expect(now.at(-1)!.linked!.state).toBe('off');
    expect(withLinkedView(THE_FOUR, garage!)).toHaveLength(5);
    // Before the first look at everybody one of them alone would look like all there are.
    expect(withLinkedView([], garage!)).toEqual([]);
  });
});

describe('who can be asked', () => {
  it('the linked ones stand after the four, without those that are off or not here', () => {
    const ais = [...viewsWith(STUDY, {}), ...viewsWith(GARAGE, { state: 'off', isOn: false }), ...viewsWith(CLOUD, { state: 'not_here' })];
    expect(inPicker(['claude'], mac(ais))).toEqual([...PROVIDER_IDS, STUDY_ID]);
    // Somebody who was chosen before stays to be seen, so that the owner can take it out.
    expect(inPicker([GARAGE_ID], mac(ais))).toContain(GARAGE_ID);
  });

  it('a computer that sleeps can be chosen, and Auto leaves it alone', () => {
    const away = inState(STUDY, 'away');
    expect(pickerWords(STUDY_ID, away)).toEqual(expect.objectContaining({ isOut: false, line: 'this Mac, no answer now' }));
    expect(listReadyProviders(away)).toContain(STUDY_ID);
    expect(listByItself(mac(viewsWith(STUDY, { state: 'away' }), NOBODY))).toEqual([]);
  });

  it.each([
    ['key', 'Study needs a new key.'],
    ['no_credit', 'Study has no credit left.'],
    ['off', 'Study is switched off.'],
  ] as const)('one that cannot answer is greyed with the reason: %s', (state, long) => {
    expect(pickerWords(STUDY_ID, inState(STUDY, state))).toEqual(expect.objectContaining({ isOut: true, long }));
  });

  it('one that was removed is not only switched off', () => {
    const gone = readProviders({ providers: THE_FOUR, linked: { ais: [], gone: views([STUDY]) } });
    expect(pickerWords(STUDY_ID, gone)).toEqual({ isOut: true, line: 'Not linked any more', long: 'Study is not linked any more.' });
  });

  it('beside a name stands where it is or that it costs money, and that it cannot search the web', () => {
    const providers = mac(views([STUDY, GARAGE, CLOUD]));
    expect(pickerWords(STUDY_ID, providers)!.line).toBe('this Mac');
    expect(pickerWords(GARAGE_ID, providers)!.line).toBe('your computer');
    expect(pickerWords(CLOUD_ID, providers)!.line).toBe('costs money');
    expect(pickerWords(STUDY_ID, providers)!.long).toBe('On this Mac · Costs nothing · No web search');
    const free = mac(viewsWith(CLOUD, { price: { fast: 0, deep: 0, asOf: 0 } }));
    expect(pickerWords(CLOUD_ID, free)!.line).toBe('costs nothing');
  });

  it('no more than three answer without being chosen', () => {
    const many = ['a', 'b', 'c', 'd'].map((letter): LinkedInput => ({ ...STUDY, id: `own:many00000${letter}`, name: `Many ${letter}` }));
    expect(listByItself(mac(views(many), NOBODY))).toHaveLength(3);
  });

  it('a new conversation begins with the four, and with others only when none of them is there', () => {
    expect(selectDefaultAgentsFromHealth(mac(views([STUDY, CLOUD])))).toEqual([...PROVIDER_IDS]);
    expect(selectDefaultAgentsFromHealth(mac(views([STUDY, GARAGE, CLOUD]), NOBODY))).toEqual([STUDY_ID]);
    expect(selectDefaultAgentsFromHealth(mac(views([CLOUD]), NOBODY))).toEqual([CLOUD_ID]);
  });

  it('a linked AI that was chosen is never exchanged for somebody else', () => {
    const providers = mac(viewsWith(STUDY, { state: 'off', isOn: false }));
    expect(usableAgents([STUDY_ID], providers)).toEqual([STUDY_ID]);
    expect(sayNotLinked([STUDY_ID], providers)!.words).toBe('Study is switched off. Nobody else is asked in its place.');
    expect(notLinked([STUDY_ID], [])).toEqual([]);
    expect(notLinked([STUDY_ID], inState(STUDY, 'away'))).toEqual([]);
  });

  it('`@all` means the four that are set up and own computers, four at most, and no company', () => {
    const providers = mac(views([STUDY, GARAGE, CLOUD]), [healthOf('claude'), healthOf('grok', { ready: false, authStatus: 'missing' })]);
    expect(whoIsCalled('@all hello', providers)).toEqual(['claude', STUDY_ID]);
    expect(whoIsCalled('@all hello', mac(views([STUDY, SLOW])))).toEqual([...PROVIDER_IDS]);
    expect(whoIsCalled('@cloud-example hello', providers)).toEqual([CLOUD_ID]);
    expect(whoIsCalled('hello', providers)).toBeNull();
    // Whoever calls one that was removed is told so, and nobody else answers.
    const gone = readProviders({ providers: THE_FOUR, linked: { ais: [], gone: views([STUDY]) } });
    expect(whoIsCalled('@study hello', gone)).toEqual([STUDY_ID]);
  });

  it('Auto says why it asks nobody, and who can be chosen instead', () => {
    const company = mac(viewsWith(CLOUD, { byItself: false }), NOBODY);
    expect(whyNobodyByItself(company)).toEqual({
      words: 'Cloud Example may cost money, so Auto does not ask it by itself. Choose it yourself, or allow it on your Mac.',
      choose: [CLOUD_ID],
    });
    expect(noReadyProviders(company)).toBe(false);
    expect(canAskNow(company)).toEqual([CLOUD_ID]);
    expect(canAskNow(mac(viewsWith(CLOUD, { state: 'key' }), NOBODY))).toEqual([]);
    expect(whyNobodyByItself(mac(viewsWith(STUDY, { state: 'away' }), NOBODY))!.words).toBe(
      'Study does not answer right now, so Auto does not ask it by itself. Choose it yourself.',
    );
    // Whoever allowed a company already is not told that it may cost money.
    expect(whyNobodyByItself(mac(viewsWith(CLOUD, { state: 'away' }), NOBODY))!.words).toBe(
      'Cloud Example does not answer right now, so Auto does not ask it by itself. Choose it yourself.',
    );
    // The company is named, and not the computer that answers only by hand.
    const both = mac([...viewsWith(CLOUD, { byItself: false }), ...views([GARAGE]).map((view) => ({ ...view, byItself: false }))], NOBODY);
    expect(whyNobodyByItself(both)!.words).toContain('Cloud Example may cost money, so Auto does not ask it');
    expect(whyNobodyByItself(both)!.choose).toEqual([CLOUD_ID, GARAGE_ID]);
    expect(whyNobodyByItself(mac(views([STUDY]), NOBODY))).toBeNull();
    expect(whyNobodyByItself(mac(viewsWith(CLOUD, { byItself: false })))).toBeNull();
  });

  it('one whose price is 0 may not cost money, and is still not asked without a yes', () => {
    const free = mac([...viewsWith(FREE, { byItself: false }), ...views([GARAGE])], NOBODY);
    expect(whyNobodyByItself(free)!.words).toBe(
      'Auto does not ask Cloud Example and Garage by itself. Choose them yourself, or allow it on your Mac.',
    );
    expect(sayBefore({ intent: 'single', agents: [CLOUD_ID] }, free)).toBe('Goes to Cloud Example (api.example.com).');
    // As soon as one of its answers costs something, it says so again.
    for (const price of ['unknown', { fast: 0, deep: 0.004, asOf: 0 }] as const) {
      const words = whyNobodyByItself(mac(viewsWith(CLOUD, { byItself: false, price }), NOBODY))!.words;
      expect(words).toContain('Cloud Example may cost money, so Auto does not ask it');
    }
  });

  it('a linked AI with an empty account is at no limit that ends by itself', () => {
    expect(agentsAtLimit({ content: 'Hello', mode: 'parallel', selectedAgents: [CLOUD_ID] }, inState(CLOUD, 'no_credit'))).toEqual([]);
    expect(describeFailure('API_QUOTA_EXCEEDED', 'Cloud Example', true)).toBe('Cloud Example has no credit left.');
  });

  it('the team that Auto would call has no company in it', () => {
    expect(countTeam({ selectedAgents: [STUDY_ID] }, mac(views([STUDY, CLOUD]), NOBODY))).toBe(1);
    expect(countTeam({ selectedAgents: [] }, mac(views([CLOUD]), NOBODY))).toBe(0);
    expect(countTeam({ selectedAgents: ['claude'] }, mac(views([STUDY, CLOUD])))).toBe(4);
  });
});

describe('above an answer', () => {
  const HINT = 'The team needs two agents that are ready';
  const CHOSEN = { policy: 'manual', source: 'manual', outcome: 'single', resolvedMode: 'parallel', quality: 'fast', taskClass: 'other', confidence: 1, reason: 'Chosen' };
  const badge = (selectedAgents: ProviderId[], providers: ProviderHealth[]): string =>
    renderToStaticMarkup(
      createElement(RoutingBadge, {
        run: { id: 'r', status: 'completed', mode: 'parallel', selectedAgents, configSnapshot: { routing: { ...CHOSEN, agents: selectedAgents } } } as unknown as RunRecord,
        providers,
        onEscalate: () => {},
      }),
    );

  it('nobody who has linked one AI alone is told of a team', () => {
    expect(badge([STUDY_ID], mac(views([STUDY]), NOBODY))).toBe('');
    expect(badge([CLOUD_ID], mac(views([CLOUD]), NOBODY))).toBe('');
  });

  it('nobody is told that two are missing who could choose a second one', () => {
    const claude = [healthOf('claude')];
    expect(badge(['claude'], mac(views([CLOUD]), claude))).toBe('');
    expect(badge(['claude'], mac(views([STUDY, CLOUD]), claude))).toBe('');
    expect(badge(['claude'], mac(viewsWith(CLOUD, { state: 'no_credit' }), claude))).toContain(HINT);
  });

  it('for the four it is as before', () => {
    expect(badge(['claude'], THE_FOUR)).toContain('Ask the whole team');
    expect(badge(['claude'], [healthOf('claude'), ...NOBODY.slice(1)])).toContain(HINT);
    expect(badge(['claude'], THE_FOUR)).not.toContain('Goes to');
    expect(badge([CLOUD_ID], mac(views([CLOUD])))).toContain('Goes to Cloud Example (api.example.com) and costs money.');
  });
});

describe('below an answer that was worked out', () => {
  const below = (selectedAgents: ProviderId[], writer: ProviderId, providers: ProviderHealth[]): string => {
    const said = (id: string, kind: string, agentId: ProviderId) =>
      ({ id, runId: 'r', role: 'assistant', kind, agentId, status: 'completed', content: 'Yes.', createdAt: 1, updatedAt: 1 }) as unknown as MessageRecord;
    const html = renderToStaticMarkup(
      createElement(CouncilTurnView, {
        run: { id: 'r', status: 'completed', mode: 'council', selectedAgents, startedAt: 1, completedAt: 2, configSnapshot: {} },
        rounds: [], messages: [...selectedAgents.map((id) => said(id, 'draft', id)), said('s', 'synthesis', writer)], providers,
        onExpand: () => {}, onProceed: () => {}, onAddRound: () => {}, onSynthesize: () => {}, onRetryMessage: () => {}, onCancelAgent: () => {}, onToast: () => {},
      } as unknown as Parameters<typeof CouncilTurnView>[0]),
    );
    return html.slice(html.lastIndexOf('One more round</button>')).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
  };

  it('stands where one more round goes, and that it costs money', () => {
    const providers = mac(views([STUDY, CLOUD]));
    expect(below(['claude', CLOUD_ID, STUDY_ID], 'claude', providers)).toBe(
      'One more round|Write the final answer again|One more round: goes to Cloud Example (api.example.com) and costs money.|',
    );
    expect(below(['claude', CLOUD_ID], CLOUD_ID, providers)).toContain('|Goes to Cloud Example (api.example.com) and costs money.|');
    expect(below(['claude', STUDY_ID], STUDY_ID, providers)).toBe('One more round|Write the final answer again|');
    expect(below(['claude', 'grok'], 'grok', THE_FOUR)).toBe('One more round|Write the final answer again|');
  });
});

describe('below answers side by side', () => {
  it('stands where they go when they are weighed against each other', () => {
    const below = (selectedAgents: ProviderId[], providers: ProviderHealth[]): string => {
      const messages = selectedAgents.map((agentId) => ({ id: agentId, runId: 'r', role: 'assistant', kind: 'reply', agentId, status: 'completed', content: 'Yes.', createdAt: 1, updatedAt: 1 }));
      const html = renderToStaticMarkup(
        createElement(ParallelTurnView, {
          run: { id: 'r', status: 'completed', mode: 'parallel', selectedAgents, startedAt: 1, completedAt: 2, configSnapshot: {} },
          messages, providers, onExpand: () => {}, onRetryMessage: () => {}, onCancelAgent: () => {}, onAddAgent: () => {}, onPromoteToCouncil: () => {}, onToast: () => {},
        } as unknown as Parameters<typeof ParallelTurnView>[0]),
      );
      return html.slice(html.lastIndexOf('turn-followups">')).replace(/<[^>]+>/g, '|');
    };
    const claude = [healthOf('claude')];
    expect(below(['claude', CLOUD_ID], mac(views([STUDY, CLOUD]), claude))).toContain('|Work It Out: goes to Cloud Example (api.example.com) and costs money.|');
    expect(below(['claude', STUDY_ID], mac(views([STUDY, CLOUD]), claude))).not.toContain('Work It Out: ');
    expect(below(['claude'], mac(views([STUDY, CLOUD]), claude))).not.toContain('Work It Out');
    expect(below(['claude', CLOUD_ID], mac(viewsWith(CLOUD, { state: 'off' }), claude))).not.toContain('goes to');
    expect(below(['claude', 'grok'], THE_FOUR)).not.toContain('goes to');
  });
});

describe('before a message is sent', () => {
  const all = [STUDY, GARAGE, CLOUD, SLOW, SMALL];
  const say = (intent: 'auto' | 'single' | 'parallel' | 'team' | 'council', agents: ProviderId[], ais = views(all)) =>
    sayBefore({ intent, agents }, mac(ais));

  it('a company is named with its address and the money', () => {
    expect(say('single', [CLOUD_ID])).toBe('Goes to Cloud Example (api.example.com) and costs money.');
    expect(say('single', [CLOUD_ID], viewsWith(CLOUD, { price: { fast: 0, deep: 0, asOf: 0 } }))).toBe(
      'Goes to Cloud Example (api.example.com).',
    );
    expect(say('single', [CLOUD_ID], viewsWith(CLOUD, { passesOn: true }))).toBe(
      'Goes to Cloud Example, which passes it on to another company, and costs money.',
    );
    // Auto takes one of them, and nobody knows which.
    const two = [...viewsWith(CLOUD, {}), ...viewsWith({ ...CLOUD, id: 'own:cloud00002', name: 'B', placeName: 'B (b.example)' }, {})];
    expect(say('auto', [CLOUD_ID, 'own:cloud00002'], two)).toBe('Goes to Cloud Example (api.example.com) or B (b.example) and costs money.');
    expect(say('parallel', [CLOUD_ID, 'own:cloud00002'], two)).toBe('Goes to Cloud Example (api.example.com) and B (b.example), and costs money.');
  });

  it('nothing is said to go to one that cannot be asked', () => {
    for (const state of ['key', 'no_credit', 'rest', 'off'] as const) {
      expect(say('single', [CLOUD_ID], viewsWith(CLOUD, { state }))).toBeNull();
      const picker = renderToStaticMarkup(
        createElement(AgentPickerBar, { selectedAgents: ['claude'], providers: inState(CLOUD, state), mentionOverride: [CLOUD_ID], onToggleAgent: () => {} }),
      );
      expect(picker).toContain('Cloud Example');
      expect(picker).not.toMatch(/This message goes to|No web search with/);
    }
    expect(say('parallel', ['claude', CLOUD_ID, STUDY_ID], [...viewsWith(CLOUD, { state: 'key' }), ...views([STUDY])])).toBeNull();
  });

  it('own computers that are quick and alone need no words', () => {
    expect(say('single', [STUDY_ID])).toBeNull();
    expect(say('parallel', ['claude', GARAGE_ID])).toBeNull();
  });

  it('a slow one says how long it needs, and longer when everybody answers twice', () => {
    expect(say('single', ['own:slow000001'])).toBe('A long answer takes about 4 minutes on this Mac.');
    expect(say('council', ['own:slow000001', 'claude'])).toBe('2 long answers, one after the other, take about 7 minutes.');
    // How much a team writes shows only when it has a plan.
    expect(say('team', ['own:slow000001', 'claude'])).toBeNull();
  });

  it('two on one computer take turns', () => {
    expect(say('parallel', [STUDY_ID, 'own:slow000001'], views([STUDY, { ...SLOW, settings: { ...SLOW.settings, speed: null } }]))).toBe(
      'Study and Slow share a computer and take turns.',
    );
  });

  it('a team says who is too small for it, and what it does without anybody who divides the work', () => {
    expect(say('team', ['claude', STUDY_ID, 'own:small00001'])).toContain('Small is too small for teamwork, so Claude and Study work without it.');
    expect(say('team', [STUDY_ID, GARAGE_ID])).toBe(
      'None of them can divide the work, so everybody answers and one of them joins the answers.',
    );
    expect(say('council', [STUDY_ID, GARAGE_ID])).toBeNull();
    const small: LinkedInput[] = [SMALL, { ...SMALL, id: 'own:small00002', name: 'Tiny' }];
    expect(say('team', ['own:small00001', 'own:small00002'], views(small))).toContain(
      'Small and Tiny are too small for teamwork. Let one of them answer alone.',
    );
  });

  it('the companies that stand there are told to the Mac, and no others', () => {
    expect(companiesAmong(['claude', STUDY_ID, CLOUD_ID], mac(views(all)))).toEqual([CLOUD_ID]);
  });

  it('beside a button that asks at once the same words stand', () => {
    const providers = mac(views(all));
    expect(sayBesideAsk(['claude', STUDY_ID, CLOUD_ID], providers)).toBe(
      'Cloud Example: goes to Cloud Example (api.example.com) and costs money.',
    );
    expect(sayWhereTo(STUDY_ID, providers)).toBe('this Mac');
    expect(sayPlaceAndMoney([STUDY_ID, GARAGE_ID], providers)).toBeNull();
    expect(sayPlace([CLOUD_ID], providers)).toBe('Goes to Cloud Example (api.example.com).');
  });

  it('the question whether a company may be asked has a yes and a no', () => {
    mac(views(all));
    const html = renderToStaticMarkup(
      createElement(BeforeSending, {
        stop: null,
        question: { words: 'Ask Cloud Example? It costs money.', where: 'Goes to Cloud Example (api.example.com).', yes: 'Ask Cloud Example' },
        onChoose: () => {},
        onYes: () => {},
        onNo: () => {},
      }),
    );
    expect(html).toContain('Ask Cloud Example? It costs money.');
    expect(html).toContain('api.example.com');
    expect(html.match(/<button/g)).toHaveLength(2);
  });
});

describe('the picker', () => {
  const bar = (chosen: ProviderId[], providers: ProviderHealth[], singleSelect = false) =>
    renderToStaticMarkup(
      createElement(AgentPickerBar, { selectedAgents: chosen, providers, onToggleAgent: () => {}, singleSelect } as never),
    );

  it('is full with four, and says so only while there are others', () => {
    expect(bar([...PROVIDER_IDS], THE_FOUR)).not.toContain('at most');
    const html = bar([...PROVIDER_IDS], mac(views([STUDY])));
    expect(html).toContain('4 agents at most. Take one out to choose another.');
    expect(html.match(/disabled=""/g)).toHaveLength(1);
    const mixed = bar(['claude', 'grok', STUDY_ID, GARAGE_ID], mac(views([STUDY, GARAGE, CLOUD])));
    expect(mixed.match(/disabled=""/g)).toHaveLength(3);
    expect(mixed.match(/aria-pressed="true"[^>]*disabled/g)).toBeNull();
    expect(bar(['claude'], mac(views([STUDY])))).not.toContain('disabled');
  });

  it('says that the chosen ones cannot search the web', () => {
    const providers = mac(views([STUDY, GARAGE]));
    expect(bar(['claude'], providers)).not.toContain('picker-hint');
    expect(bar([STUDY_ID], providers)).toContain('No web search with Study.');
    expect(bar([STUDY_ID, GARAGE_ID], providers)).toContain('No web search with the AIs you linked.');
  });

  it('shows a name as text, whatever stands in it', () => {
    const html = bar(['claude'], mac(viewsWith(STUDY, { name: '<b>Study</b>' })));
    expect(html).toContain('&lt;b&gt;Study&lt;/b&gt;');
  });
});

describe('an answer', () => {
  const answer = (news: Partial<MessageRecord> = {}): MessageRecord =>
    ({
      id: 'm',
      kind: 'reply',
      role: 'assistant',
      status: 'completed',
      agentId: CLOUD_ID,
      transportMode: 'linked',
      modelId: 'cloud-fast',
      content: 'Here it is.',
      thinking: '',
      citations: [],
      activity: [],
      estimatedCostUsd: null,
      createdAt: 0,
      ...news,
    }) as MessageRecord;
  const asked = { name: 'Cloud Example', short: 'cloud-example', place: 'company' as const, placeName: 'Cloud Example (api.example.com)', model: 'cloud-fast' };
  const card = (message: MessageRecord, notes = {}, linked = { [CLOUD_ID]: asked }) =>
    renderToStaticMarkup(
      createElement(
        LinkedOfTurn.Provider,
        { value: linked },
        createElement(NotesOfAnswers.Provider, { value: notes }, createElement(MessageCard, { message, onToast: () => {} } as never)),
      ),
    );

  it('says where it was written, by which model and what it cost', () => {
    mac(views([CLOUD]));
    const html = card(answer({ estimatedCostUsd: 0.004 }));
    expect(html).toContain('<span class="transport-tag">Cloud Example</span>');
    expect(html).toContain('cloud-fast');
    expect(html).not.toContain('price not known');
    expect(card(answer())).toContain('price not known');
    expect(hasNoPrice(answer(), { ...asked, place: 'this-mac' })).toBe(false);
  });

  it('keeps the place it was sent to, also when the AI moved since', () => {
    const now = mac(viewsWith(CLOUD, { place: 'this-mac', placeName: 'Ollama' })).at(-1);
    expect(whereItWas(asked, now)).toBe('Cloud Example');
    expect(whereItWas(undefined, now)).toBe('this Mac');
  });

  it('says what it waits for before the first word', () => {
    const writing = answer({ status: 'streaming', content: '', gotPlaceAt: 1 } as Partial<MessageRecord>);
    expect(card(writing, notesOf({ m: 'loading' }))).toContain('Loading the model. This can take some minutes.');
    expect(card(writing, notesOf({ m: 'reading' }))).toContain('Reading your question.');
    expect(card({ ...writing, content: 'Now' }, notesOf({ m: 'reading' }))).not.toContain('Reading your question.');
    // Whoever reads the work of others, or an earlier step, does not only read the question.
    const reads = (kind: MessageRecord['kind'], isStep = false) => {
      const message = { ...writing, kind } as MessageRecord;
      const turn = createElement(MessageCard, { message, isStep, onToast: () => {} } as never);
      return /Reading[^<]*/.exec(renderToStaticMarkup(createElement(NotesOfAnswers.Provider, { value: notesOf({ m: 'reading' }) }, turn)))?.[0];
    };
    expect(reads('team_plan')).toBe('Reading your question.');
    for (const kind of ['critique', 'synthesis', 'relay_step', 'subtask', 'team_answer', 'team_review', 'team_revision'] as const) {
      expect(reads(kind), kind).toBe('Reading.');
    }
    expect(reads('reply', true)).toBe('Reading.');
    expect(waitsFor(STUDY_ID)).toBe('Waits for its turn');
    expect(waitsFor('claude')).not.toBe('Waits for its turn');
  });

  it('says so in the picture of who does what as well', () => {
    const run = { id: 'r', mode: 'parallel', status: 'running', selectedAgents: [CLOUD_ID], configSnapshot: {}, startedAt: 0 } as unknown as RunRecord;
    const step = { id: 'm', agentId: CLOUD_ID, kind: 'answer', state: 'working', words: 0, start: 0, end: null, asked: [], message: answer({ status: 'streaming', content: '' }) } as never;
    const detail = (notes = {}, of = run) => describeRows(of, [step], { live: true, now: 1000, notes })[0]!.detail;
    expect(detail(notesOf({ m: 'loading' }))).toBe('Loading the model. This can take some minutes.');
    expect(detail(notesOf({ m: 'reading' }))).toBe('Reading your question.');
    const part = { ...run, configSnapshot: { extras: { partOf: { workflow: 'w', step: 's', part: 2, of: 3, title: 'Check' } } } } as unknown as RunRecord;
    expect(detail(notesOf({ m: 'reading' }), part)).toBe('Reading.');
    expect(detail()).toBe('Thinking');
  });

  it('says what the AI did not see, now and after a reload', () => {
    mac(views([CLOUD]));
    expect(sayMissed('Study', ['older', 'files', 'files'])).toBe(
      'Study saw only the last part of this conversation and only a part of the files.',
    );
    expect(sayMissed('Study')).toBeNull();
    const words = 'Cloud Example saw only a part of your notes.';
    expect(card(answer(), withNote({}, { messageId: 'm', missed: ['notes'] }))).toContain(words);
    expect(card(answer(), {}, { [CLOUD_ID]: { ...asked, missed: ['notes'] } } as never)).toContain(words);
    expect(card(answer({ status: 'error' }), withNote({}, { messageId: 'm', missed: ['notes'] }))).not.toContain(words);
  });

  it('news about one answer leave what is known of the others', () => {
    const notes = withNote(notesOf({ a: 'loading', b: 'reading' }), { messageId: 'a', missed: ['older'] });
    expect(notes).toEqual({ a: { stage: 'loading', missed: ['older'] }, b: { stage: 'reading' } });
  });

  it('that took too long goes on where it stopped', () => {
    expect(hintFor({ errorCode: 'CLI_TIMEOUT_WALL', agentId: STUDY_ID } as MessageRecord)).toBe('Try again. It goes on where it stopped.');
    expect(hintFor({ errorCode: 'CLI_TIMEOUT_WALL', agentId: 'claude' } as MessageRecord)).not.toContain('goes on');
  });

  it('that was read before a connection is asked for is named in the question', () => {
    mac(views([STUDY]));
    const asked = (question: Partial<ToolCallView['question']>): string[] => {
      const call = { id: 'c', runId: 'run', agent: 'claude', connection: 'Notion', state: 'waiting', because: 'mixed', question } as ToolCallView;
      return warningsOf(call, [call]);
    };
    const wrote = 'Study has written something for this question, and Claude may have read it. Look closely at what would be sent.';
    expect(asked({ writers: [STUDY_ID], hasFiles: false })).toEqual([wrote]);
    expect(asked({ writers: [STUDY_ID], hasFiles: true })).toEqual([expect.stringContaining('Files of your project may have been read'), wrote]);
    expect(asked({ writers: [], hasFiles: true })).toEqual([expect.stringContaining('Files of your project may have been read')]);
  });

  it('that failed says so in words for a linked AI', () => {
    mac(views([STUDY]));
    expect(describeFailure('AI_AWAY', 'Study', true)).toBe('Study does not answer right now.');
    expect(describeFailure('AI_NOT_LINKED', 'Study', true)).toBe('Study is not linked any more, or it is switched off.');
    expect(describeFailure('CONTEXT_BUDGET_EXCEEDED', 'Study', true)).toBe('This is too long for Study.');
    const hint = hintFor({ errorCode: 'API_AUTH_INVALID', agentId: STUDY_ID } as MessageRecord);
    expect(hint).toBe('Enter a new key for Study on your Mac with `npm run ais`, then tap Retry.');
  });

  it('after a new key or new credit one tap brings it back', () => {
    const offers = (providers: ProviderHealth[]): string =>
      renderToStaticMarkup(createElement(ProviderReconnect, { providers, onReconnect: async () => {} })).replace(/<[^>]+>/g, '');
    expect(offers(inState(CLOUD, 'no_credit'))).toBe('Cloud Example: top up your account there.Try again');
    expect(offers(inState(CLOUD, 'key'))).toBe('Cloud Example: enter a new key with npm run ais on your Mac.Try again');
    for (const state of ['ready', 'rest', 'off', 'away'] as const) expect(offers(inState(CLOUD, state))).toBe('');
    expect(offers([healthOf('claude', { ready: false, circuitState: 'open_quota' })])).toBe('');
  });

  it('above that line the box does not give the same advice once more', () => {
    const offline = (providers: ProviderHealth[]) => {
      const lines = renderToStaticMarkup(createElement(ProviderReconnect, { providers, onReconnect: async () => {} }));
      return `${sayNobodyReady(providers)} ${lines.replace(/<[^>]+>/g, '')}`;
    };
    const alone = (state: LinkedState, input = CLOUD) => mac(viewsWith(input, { state }), NOBODY);
    expect(offline(alone('no_credit'))).toBe('No agent is ready. Cloud Example: top up your account there.Try again');
    expect(offline(alone('key'))).toBe('No agent is ready. Cloud Example: enter a new key with npm run ais on your Mac.Try again');
    // Whatever has no line of its own is said as before.
    expect(offline(alone('off'))).toBe('No agent is ready. Switch on Cloud Example under Your AIs, then try again. ');
    const both = mac([...viewsWith(CLOUD, { state: 'no_credit' }), ...viewsWith(STUDY, { state: 'off' })], NOBODY);
    expect(sayNobodyReady(both)).toBe('No agent is ready.');
    expect(sayNobodyReady(NOBODY)).toBe(`No agent is ready. ${describeNoneReady(NOBODY)}`);
  });

  it('nothing stands there twice', () => {
    mac(views([CLOUD]));
    const card = (reason: Reason, choice = 'other'): (string | null)[] => {
      const ai = { ...linkedAi(CLOUD), choice };
      const { code, message } = wordsFor({ reason, words: 'Try later' }, ai, { model: 'big:70b', room: 16_384, hasKey: true });
      const failed = { agentId: CLOUD_ID, errorCode: code, errorDetail: message } as MessageRecord;
      return [describeFailure(code, 'Cloud Example', true), failureDetail(failed), hintFor(failed)];
    };
    expect(card('key')).toEqual([
      'The API key for Cloud Example is missing or was refused.',
      null,
      'Enter a new key for Cloud Example on your Mac with `npm run ais`, then tap Retry.',
    ]);
    expect(card('key', 'qwen')[1]).toBe('A key works only in its own region.');
    expect(card('no-credit')).toEqual([
      'Cloud Example has no credit left.',
      'Cloud Example says: “Try later”',
      'Top up your account with Cloud Example, or ask another agent.',
    ]);
    expect(card('too-long')).toEqual([
      'This is too long for Cloud Example.',
      'It takes in about 18 pages at once.',
      'Shorten the message, start a new conversation, or ask another agent.',
    ]);
    expect(card('no-model')).toEqual([
      'Cloud Example does not know the chosen model.',
      'The model big:70b is not there any more.',
      'Choose another model for Cloud Example on your Mac with `npm run ais`.',
    ]);
    expect(card('other')[1]).toBe('Cloud Example says: “Try later”');
    expect(card('content')).toEqual([
      'Cloud Example stopped without an answer.',
      'Cloud Example refused to answer this. Cloud Example says: “Try later”',
      'Tap Retry or reword the message.',
    ]);
    expect(card('form')[2]).toBe('If the message is very long, shorten it or start a new conversation.');
    expect(card('pause')[2]).toBe('Wait a moment, then tap Retry, or ask another agent.');
    expect(card('no-memory')[1]).toBe('There is not enough memory for this model. Choose a smaller one, or fewer pages.');
  });
});

it('one that was switched off or removed while it wrote is not asked with "what is still there"', () => {
  const stopped = { errorCode: 'ACCESS_LOWERED', agentId: STUDY_ID } as MessageRecord;
  expect(describeFailure('ACCESS_LOWERED', 'Study', true)).toBe('Study was stopped, because something was switched off or changed.');
  expect(hintFor(stopped)).toBe('Tap Retry, or ask another agent.');
  expect(describeFailure('ACCESS_LOWERED', 'Claude')).toContain('because something it was using was switched off');
  expect(hintFor({ ...stopped, agentId: 'claude' })).toContain('Claude then uses only what is still there.');
});

describe('money, files and tasks', () => {
  const providers = () => mac(views([STUDY, GARAGE, CLOUD]));

  it('what it has cost, or that nobody knows', () => {
    const usage = { providers: [{ provider: CLOUD_ID, windows: [], canRefresh: false, last7Days: { messages: 3, inputTokens: 1, outputTokens: 1, costUsd: 0.03 } }] } as UsageOverview;
    expect(sayMoney(CLOUD_ID, providers(), usage)).toBe('About 3 cents in 7 days');
    expect(sayMoney(CLOUD_ID, providers(), { providers: [{ provider: CLOUD_ID, last7Days: { costUsd: 0.0004 } }] } as unknown as UsageOverview)).toBe('Less than 0.1 cents in 7 days');
    expect(sayMoney(CLOUD_ID, providers(), null)).toBe('No costs in 7 days');
    expect(sayMoney(STUDY_ID, providers(), null)).toBe('Costs nothing');
    expect(sayMoney(CLOUD_ID, mac(viewsWith(CLOUD, { price: 'unknown' })), usage)).toBe('Price not known');
  });

  it('what it has cost stays there when it is switched off', () => {
    const used = (provider: ProviderId, messages: number) => ({ provider, windows: [], canRefresh: false, last7Days: { messages, inputTokens: 1, outputTokens: 1, costUsd: messages / 100 } });
    const off = mac(viewsWith(CLOUD, { state: 'off', isOn: false }), [healthOf('claude'), healthOf('grok', { ready: false, authStatus: 'missing' })]);
    const cost = (...usage: ReturnType<typeof used>[]): Array<string | null> => {
      const overview = { providers: usage } as UsageOverview;
      return listAis(off, overview).map((id) => `${id} ${aiLine(id, off, overview)}`);
    };
    expect(cost(used('claude', 2), used(CLOUD_ID, 3))).toEqual(['claude No figures yet.', `${CLOUD_ID} Cloud Example, about 3 cents in 7 days`]);
    // Its switch is on its page, so it stays in the list without a cost as well.
    expect(cost(used('claude', 2), used(CLOUD_ID, 0))).toEqual(['claude No figures yet.', `${CLOUD_ID} Cloud Example, no costs in 7 days`]);
    expect(cost(used('claude', 2), used('grok', 3)).join()).not.toContain('grok');
  });

  it('its page shows place and price, and a switch that works only where it can help', () => {
    const html = (ais: LinkedView[]) =>
      ais.map((ai) => renderToStaticMarkup(createElement(LinkedSwitch, { ai, onSwitch: async () => {} }))).join('');
    const all = html(views([STUDY, GARAGE, CLOUD]));
    expect(all.match(/role="switch"/g)).toHaveLength(3);
    for (const words of ['On this Mac', 'On another computer of yours (mini.local)', 'Cloud Example (api.example.com)', 'Costs nothing', 'about 0.4 cents']) {
      expect(all).toContain(words);
    }
    expect(all).not.toContain('disabled');
    expect(html(viewsWith(STUDY, { isTested: false, isOn: false, state: 'off' }))).toContain('disabled');
    expect(html(viewsWith(STUDY, { state: 'not_here' }))).toContain('disabled');
  });

  it('files of a folder go to a company as text, and it is named', () => {
    expect(sayFilesAsText(['claude', STUDY_ID, CLOUD_ID], providers())).toEqual([
      'Study cannot open the folder. The app sends it the files it needs as text.',
      'Cloud Example cannot open the folder. The app sends the texts of files to Cloud Example (api.example.com).',
    ]);
  });

  it('a linked AI gets neither the web nor a folder, whatever is switched on', () => {
    const access = {
      agents: [{ provider: STUDY_ID, limit: { web: true, files: true, changes: true }, supported: { web: false, files: false, changes: true } }],
      projects: [],
    } as unknown as AccessOverview;
    const [state] = describeAgentAccess(access, [STUDY_ID], { ...NEW_CONVERSATION, webAccess: true });
    expect(state!.web).toBe('linked');
  });

  it('scheduled tasks go to nobody who may cost money or answers only by hand', () => {
    expect(barredAgents(providers())).toEqual([GARAGE_ID, CLOUD_ID]);
    expect(sayBarred(providers())).toEqual([
      'Cloud Example may cost money, so it cannot do scheduled tasks.',
      'Garage answers only when you choose it yourself, so it cannot do scheduled tasks.',
    ]);
    expect(sayBarred(mac(views([FREE])))).toEqual(['Cloud Example answers at a company, so it cannot do scheduled tasks.']);
    expect(whoeverHasRoom(providers())).toEqual([...PROVIDER_IDS]);
    expect(whoeverHasRoom(mac(views([STUDY, GARAGE, CLOUD]), NOBODY))).toEqual([STUDY_ID]);
    expect(whoeverHasRoom(mac(views([CLOUD]), NOBODY))).toEqual([]);
  });

  it('a task for linked AIs alone uses no plan, and can have neither the web nor connections', () => {
    providers();
    const task = { ...newTask({ question: 'Say hello' }, 'UTC'), title: 'Hello', who: [STUDY_ID] };
    expect(sayWhatWillHappen(task, null)[0]).toMatch(/ questions a month\.$/);
    expect(sayWhatWillHappen({ ...task, who: ['claude', STUDY_ID] }, null)[0]).toMatch(/ from your plans\.$/);
    expect(missingNeed(task)).toBeNull();
    expect(missingNeed({ ...task, web: true })).toBe('Study cannot search the web. Switch that off, or choose who should do it.');
    expect(missingNeed({ ...task, connections: ['notes-1'] })).toContain('Study cannot use connections.');
    expect(missingNeed({ ...task, who: ['claude', STUDY_ID], web: true })).toBeNull();
    expect(missingNeed({ ...task, who: [], web: true })).toBeNull();
  });

  it('a new task for whoever has room says what a linked AI can do, when only those are there', () => {
    const access = { agents: PROVIDER_IDS.map((provider) => ({ provider, limit: { web: true, files: true }, supported: { web: true, files: true } })), projects: [] } as unknown as AccessOverview;
    const sheet = (health: ProviderHealth[], needs: string[] = []): string =>
      renderToStaticMarkup(
        createElement(ScheduleForm, {
          entry: { item: { id: 'x', title: 'Hello', ask: 'What?', text: 'Say hello.', needs, prefer: [], card: 'Hello.' }, note: '' },
          entries: [], access, providers: health, services: null,
          onOpenThread: () => {}, onOpenAis: () => {}, onSaved: () => {}, onClose: () => {}, onTyped: () => {}, onSwitchedOn: () => {}, onToast: () => {},
        } as unknown as Parameters<typeof ScheduleForm>[0]),
      ).replace(/<[^>]+>/g, '|');
    const alone = sheet(mac(views([STUDY]), NOBODY));
    expect(alone).not.toContain('from your plans');
    expect(alone).toContain('Study cannot search the web.');
    expect(alone).not.toContain('Allow it under Your AIs');
    const four = sheet(providers());
    expect(four).toContain('from your plans');
    expect(four).not.toContain('cannot search the web.|');
  });

  it('a workflow that needs the web takes only linked AIs with a step of their own', () => {
    const workflow = (needs: Wish[], who: Who = 'any') =>
      ({ item: { title: 'News', kind: 'workflow', needs, prefer: [], steps: [{ title: 'Look', who, agents: 1, do: 'Look.' }] } }) as unknown as LibraryEntry;
    const now = (entry: LibraryEntry, all = providers()) => castNow(entry, all, null);
    expect(now(workflow(['web'])).agents).toEqual([...PROVIDER_IDS]);
    expect(now(workflow(['web'], STUDY_ID)).agents).toContain(STUDY_ID);
    const alone = mac(views([STUDY]), NOBODY);
    expect(now(workflow([]), alone)).toMatchObject({ agents: [STUDY_ID], problem: null });
    expect(now(workflow(['web']), alone).problem).toBe(
      'Study cannot search the web, open files or use connections, and this workflow needs that.',
    );
    expect(now(workflow(['web']), mac([], NOBODY)).problem).toBe('No agent is ready to answer.');
  });

  it('nobody is told to switch on what a linked AI cannot use', () => {
    const entry = (more: object) =>
      ({ item: { kind: 'skill', id: 'x', title: 'Editor', card: 'It helps.', needs: [], helps: [], prefer: [], text: 'Help.', ...more }, note: '', lastUsedAt: null }) as unknown as LibraryEntry;
    const above = (more: object, agents: ProviderId[]): string =>
      renderToStaticMarkup(
        createElement(ChosenLine, {
          chosen: { role: null, skills: [{ id: 'x', name: 'Editor', staysOn: false }], workflow: null, isNew: false },
          entries: [entry(more)], cast: null, ready: [], agents, has: () => false,
          onSwitchOn: () => {}, onAbout: () => {}, onKeep: () => {}, onTakeOff: () => {},
        } as unknown as Parameters<typeof ChosenLine>[0]),
      ).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').split('|Take off|')[1]!;
    providers();
    expect(above({ helps: ['web'] }, [STUDY_ID])).toBe('');
    expect(above({ needs: ['web'] }, [STUDY_ID])).toBe('Needs web search. Study cannot do that.|');
    expect(above({ helps: ['folder'] }, [STUDY_ID])).toContain('Choose one');
    for (const agents of [['claude', STUDY_ID], ['claude'], []] as ProviderId[][]) {
      expect(above({ helps: ['web'] }, agents)).toBe('Works better with web search. It is off here.|Switch it on|');
    }

    const access = { agents: [{ provider: 'claude', limit: { web: true }, supported: { web: true } }], projects: [] } as unknown as AccessOverview;
    const cards = (health: ProviderHealth[]) =>
      renderToStaticMarkup(createElement(ReadyCards, { entries: [entry({ title: 'News', needs: ['web'] })], providers: health, access, onUse: () => {}, onSeeAll: () => {}, onOtherWays: () => {} }));
    expect(cards(mac(views([STUDY]), NOBODY))).not.toContain('News');
    for (const health of [mac(views([STUDY]), [healthOf('claude')]), THE_FOUR, []]) expect(cards(health)).toContain('News');
  });

  it('a linked AI that does every step alone is not called the only one that is ready', () => {
    providers();
    const steps = [{ title: 'Write' }, { title: 'Check' }] as unknown as Parameters<typeof describeCast>[0];
    const cast = (agent: ProviderId) => ({ seats: [{ step: 1, agent }, { step: 2, agent }] }) as unknown as Parameters<typeof describeCast>[1];
    expect(describeCast(steps, cast(STUDY_ID))).toBe('Study does every step, each time fresh');
    expect(describeCast(steps, cast('claude'))).toBe('only Claude is ready, so it does every step, each time fresh');
  });

  it('a saved team tells who is not linked any more, and says nothing before the first look', () => {
    const team = ['claude', STUDY_ID] as const;
    const gone = readProviders({ providers: THE_FOUR, linked: { ais: [], gone: views([STUDY]) } });
    expect(describeAbsent(team, gone)).toBe('Study is not linked any more, so the other one works without Study.');
    expect(describeAbsent(team, [])).toBeNull();
    expect(describeAbsent(team, providers())).toBeNull();
  });

  it('a chip has a word for every state', () => {
    for (const state of ['key', 'no_credit', 'rest', 'off', 'not_here'] as const) {
      const [view] = viewsWith(STUDY, { state });
      expect(getProviderChipBadge(linkedHealth(view!)).badgeText, state).toBeTruthy();
    }
  });
});

it('a task that is made of a message keeps the linked AI that the message calls', () => {
  mac(views([STUDY]));
  const task = newTask({ question: '@study Look at the weather' }, 'UTC', mentionsHere(mac(views([STUDY]))));
  expect(task.who).toEqual([STUDY_ID]);
});
