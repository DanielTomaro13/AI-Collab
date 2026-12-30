import {
  NO_WEB_SEARCH,
  aboutMoney,
  calledByAll,
  chosenByItself,
  costWords,
  goneHealth,
  isFree,
  linkedHealth,
  linkedOnes,
  mentionsOf,
  readRunLinked,
  shortWhere,
  stateWords,
  timeWords,
  whereWords,
  type AnswerStage,
  type GoneAi,
  type LinkedView,
  type MessageStage,
  type Missed,
  type ProvidersAnswer,
  type RunLinked,
} from '../../shared/linked.js';
import { ERROR_CODES, getActionHint } from '../../shared/errors.js';
import { parseMentions, type LinkedMention } from '../../shared/mentions.js';
import { describeNoneReady, describeNotReady, isSetUp, whyNotReady } from '../../shared/readiness.js';
import { MAX_AGENTS_PER_RUN, inOrder, isBuiltIn, type LeftOut, type LinkedId, type MessageKind, type MessageRecord, type ProviderHealth, type ProviderId, type RunRecord } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName, hasName, joinNames, nameAgents, setLinkedNames, type LinkedName } from '../../shared/wording.js';
import { tellApart } from './tell-apart.js';
import { getProviderChipBadge, isLoginExpired, listAvailableAgents, listByItself, type ComposerIntent } from './format.js';

/** Links another AI, or changes one that is linked. Only the Mac can do that. */
export const AIS_COMMAND = 'npm run ais';

/** AIs that were removed. `@` still finds them, so that nobody else answers in their place. */
let goneAis: readonly GoneAi[] = [];

/** Everybody in one list, as every screen takes them: the four, then the linked AIs. */
export function readProviders({ providers = [], linked }: Partial<ProvidersAnswer>): ProviderHealth[] {
  const ais = (linked?.ais ?? []).map(tellApart);
  goneAis = (linked?.gone ?? []).map(tellApart);
  setLinkedNames([...goneAis, ...ais]);
  return ais.length > 0 ? [...providers, ...ais.map((view) => linkedHealth(view))] : providers;
}

/** Names of linked AIs, also of removed ones, for the copy on this device. */
export const namesToKeep = (providers: readonly ProviderHealth[]): GoneAi[] =>
  [...goneAis, ...linkedViews(providers)].map(({ id, name, short, letters, colour }) => ({ id, name, short, letters, colour }));

/** Takes over the names of AIs that nobody here knows. What the Mac says about the others counts more. */
export const keepNames = (names: readonly LinkedName[]): void =>
  setLinkedNames(names.filter(({ id }) => !hasName(id)).map(tellApart));

/** What a conversation itself says about those who answered in it. */
export function keepRunNames(runs: readonly Pick<RunRecord, 'configSnapshot'>[]): void {
  for (const run of runs) {
    keepNames(Object.entries(readRunLinked(run)).map(([id, { name, short }]) => ({ id: id as LinkedId, name, short })));
  }
}

/** The same list with the news about one linked AI. */
export function withLinkedView(providers: readonly ProviderHealth[], news: LinkedView): ProviderHealth[] {
  const view = tellApart(news);
  setLinkedNames([view]);
  // Before the first look at everybody the usual agents are shown.
  if (providers.length === 0) return [];
  const health = linkedHealth(view);
  const isKnown = providers.some(({ provider }) => provider === view.id);
  return isKnown ? providers.map((one) => (one.provider === view.id ? health : one)) : [...providers, health];
}

export const linkedViews = (providers: readonly ProviderHealth[]): LinkedView[] =>
  providers.flatMap(({ linked }) => linked ?? []);

/** Of the four nobody is set up here, only linked AIs. */
export const hasOnlyLinked = (providers: readonly ProviderHealth[]): boolean =>
  linkedViews(providers).length > 0 && !providers.some((health) => isBuiltIn(health.provider) && isSetUp(health));

const isCompany = ({ place }: LinkedView): boolean => place === 'company';

const viewsOf = (ids: readonly ProviderId[], providers: readonly ProviderHealth[]): LinkedView[] =>
  ids.flatMap((id) => providers.find(({ provider }) => provider === id)?.linked ?? []);

/** Everything that `@` calls a linked AI by here, also those that are off or were removed. */
export const mentionsHere = (providers: readonly ProviderHealth[]): LinkedMention[] =>
  mentionsOf(linkedViews(providers), goneAis);

/**
 * Whom a message calls with `@`, or null. With linked AIs `@all` means those of the four that are set up and own
 * computers that are ready, as many as can answer one question. Companies only when nobody else is there.
 */
export function whoIsCalled(text: string, providers: ProviderHealth[]): ProviderId[] | null {
  const { mentionedAgents, hadAll } = parseMentions(text, mentionsHere(providers));
  if (!mentionedAgents || !hadAll || linkedViews(providers).length === 0) return mentionedAgents;
  const idsOf = (some: ProviderHealth[]) => some.map(({ provider }) => provider);
  const four = idsOf(providers.filter((health) => isBuiltIn(health.provider) && isSetUp(health)));
  const all = [...new Set([...linkedOnes(mentionedAgents), ...four, ...idsOf(calledByAll(providers))])];
  const called = all.length > 0 ? all : listByItself(providers);
  return called.length > 0 ? inOrder(called.slice(0, MAX_AGENTS_PER_RUN)) : null;
}

/** What `@` calls an agent by. */
export const calledName = (id: ProviderId, providers: readonly ProviderHealth[]): string =>
  viewsOf([id], providers)[0]?.short ?? agentName(id).toLowerCase();

// ---------------------------------------------------------------------------------------------------------------------
// In a picker
// ---------------------------------------------------------------------------------------------------------------------

export interface PickerWords {
  /** Below the name where there is little room: `this Mac`, `costs money`, or what is wrong with it. */
  line: string;
  /** The same with everything that counts for the choice. */
  long: string;
  /** Nobody can choose it now. A computer that does not answer can be chosen all the same, because it may wake up. */
  isOut: boolean;
}

/** What stands beside a linked AI that can be chosen. Null for the four. */
export function pickerWords(id: ProviderId, providers: readonly ProviderHealth[]): PickerWords | null {
  if (isBuiltIn(id)) return null;
  const health = providers.find(({ provider }) => provider === id) ?? goneHealth(id);
  const reason = whyNotReady(health);
  const { linked: view } = health;
  if (reason || !view) {
    const long = `${describeNotReady({ agent: id, ...(reason ?? { why: 'gone' }) })}.`;
    return { line: (view && getProviderChipBadge(health).badgeText) ?? 'Not linked any more', long, isOut: true };
  }
  const place = isCompany(view) ? (isFree(view) ? 'costs nothing' : 'costs money') : shortWhere(view);
  const isAway = view.state === 'away';
  return {
    line: isAway ? `${place}, no answer now` : place,
    long: [whereWords(view), ...(isAway ? [stateWords(view)] : []), costWords(view), NO_WEB_SEARCH].join(' · '),
    isOut: false,
  };
}

/** Only the owner knows that the account of a company was topped up. */
export const hasNoCredit = ({ linked }: ProviderHealth): boolean => linked?.state === 'no_credit';

/** Each of them has a line of its own that says what to do, with a button (`ProviderReconnect`). */
export const needsOwner = (health: ProviderHealth): boolean => isLoginExpired(health) || hasNoCredit(health);

/** Above those lines, when nobody can answer. What the line of a linked AI says does not stand there as well. */
export function sayNobodyReady(providers: readonly ProviderHealth[]): string {
  const inLines = providers.filter((health) => health.linked && needsOwner(health));
  const advice = describeNoneReady(providers);
  return inLines.length > 0 && describeNoneReady(inLines) === advice ? 'No agent is ready.' : `No agent is ready. ${advice}`;
}

/** Who can be asked at once with one tap: linked AIs only while nothing keeps them from answering. */
export const canAskNow = (providers: ProviderHealth[]): ProviderId[] =>
  listAvailableAgents(providers).filter((id) => !pickerWords(id, providers)?.isOut);

/** Those that can be chosen, and chosen linked ones that cannot be asked any more, so that they can be taken out. */
export const inPicker = (chosen: readonly ProviderId[], providers: ProviderHealth[]): ProviderId[] => {
  const available = listAvailableAgents(providers);
  return providers.length === 0 ? available : [...new Set([...available, ...linkedOnes(chosen)])];
};

// ---------------------------------------------------------------------------------------------------------------------
// Before sending
// ---------------------------------------------------------------------------------------------------------------------

/** The message that is being written: how it is asked, and whom it may go to. */
export interface NextQuestion {
  intent: ComposerIntent | 'workflow';
  /** In a relay once for each step. */
  agents: readonly ProviderId[];
}

const unique = (words: string[]): string[] => [...new Set(words)];

/** The companies that `sayWhere` names. The Mac asks no other one without a word. */
export const companiesAmong = (agents: readonly ProviderId[], providers: readonly ProviderHealth[]): LinkedId[] =>
  viewsOf(agents, providers).filter(isCompany).map(({ id }) => id);

/** `Goes to DeepSeek (api.deepseek.com) and costs money.` */
function sayCompanies(views: readonly LinkedView[], word: 'and' | 'or', hasMoney = true): string | null {
  const companies = views.filter(isCompany);
  if (companies.length === 0) return null;
  const passing = unique(companies.filter(({ passesOn }) => passesOn).map(shortWhere));
  const places = unique(companies.map((view) => (view.passesOn ? shortWhere(view) : view.placeName)));
  const money = !hasMoney || companies.every(isFree) ? '' : ' and costs money';
  if (places.length === 1) {
    return passing.length > 0
      ? `Goes to ${places[0]}, which passes it on to another company${money && `,${money}`}.`
      : `Goes to ${places[0]}${money}.`;
  }
  const passes = passing.length > 1 ? 'pass' : 'passes';
  const then = passing.length > 0 ? ` ${joinNames(passing)} ${passes} it on to another company.` : '';
  return `Goes to ${joinNames(places, word)}${money && (word === 'and' ? `,${money}` : money)}.${then}`;
}

/** Those that a question goes to. None goes to one without a key or credit, and a computer that sleeps may wake up. */
const askedOf = (ids: readonly ProviderId[], providers: readonly ProviderHealth[]): LinkedView[] =>
  viewsOf(ids, providers).filter(({ state }) => state === 'ready' || state === 'away');

/** Only where a question goes, beside words about the money. */
export const sayPlace = (agents: readonly ProviderId[], providers: readonly ProviderHealth[]): string | null =>
  sayCompanies(viewsOf(agents, providers), 'or', false);

/** For a button that asks these agents at once. Only a company needs words. */
export const sayPlaceAndMoney = (agents: readonly ProviderId[], providers: readonly ProviderHealth[]): string | null =>
  sayCompanies(askedOf(agents, providers), 'and');

/** Beside a name: `this Mac` or `goes to DeepSeek (api.deepseek.com) and costs money`. Null for the four. */
export function sayWhereTo(id: ProviderId, providers: readonly ProviderHealth[]): string | null {
  const [view] = viewsOf([id], providers);
  if (!view) return null;
  return sayPlaceAndMoney([id], providers)?.replace(/^G/, 'g').replace(/\.$/, '') ?? shortWhere(view);
}

/** Beside buttons that ask one agent each: `DeepSeek: goes to DeepSeek (api.deepseek.com) and costs money.` */
export function sayBesideAsk(agents: readonly ProviderId[], providers: readonly ProviderHealth[]): string | null {
  const companies = viewsOf(agents, providers).filter(isCompany);
  return companies.map(({ id, name }) => `${name}: ${sayWhereTo(id, providers)}.`).join(' ') || null;
}

/** Beside one of several buttons that ask these agents again: `Work It Out: goes to DeepSeek (api.deepseek.com) and costs money.` */
export const sayOfButton = (button: string, agents: readonly ProviderId[], providers: readonly ProviderHealth[]): string | null =>
  sayPlaceAndMoney(agents, providers)?.replace(/^G/, `${button}: g`) ?? null;

function saySharing(views: readonly LinkedView[]): string | null {
  const [first] = views.filter((view) => views.some((other) => view.sharesWith.includes(other.id)));
  if (!first) return null;
  const together = views.filter((view) => view === first || first.sharesWith.includes(view.id));
  return `${joinNames(together.map(({ name }) => name))} share a computer and take turns.`;
}

/** Who sits out in a team, and what a team does without anybody who can divide the work. */
function sayTeamwork({ intent, agents }: NextQuestion, providers: readonly ProviderHealth[]): string | null {
  if ((intent !== 'team' && intent !== 'council') || agents.length < 2) return null;
  const views = viewsOf(agents, providers);
  const small = views.filter(({ worksInTeams }) => !worksInTeams).map(({ id }) => id);
  const rest = agents.filter((id) => !small.some((one) => one === id));
  if (rest.length === 0) return `${nameAgents(small)} are too small for teamwork. Let one of them answer alone.`;
  if (small.length > 0) {
    const isAre = small.length === 1 ? describeNotReady({ agent: small[0]!, why: 'too_small' }) : `${nameAgents(small)} are too small for teamwork`;
    return `${isAre}, so ${nameAgents(rest)} ${rest.length === 1 ? 'works' : 'work'} without ${small.length === 1 ? 'it' : 'them'}.`;
  }
  const canLead = agents.some((id) => views.find((view) => view.id === id)?.canLead ?? isBuiltIn(id));
  if (intent !== 'team' || canLead) return null;
  return 'None of them can divide the work, so everybody answers and one of them joins the answers.';
}

/** How long it takes, where that can be told: how much a team writes shows only when it has a plan. */
function sayTime(views: readonly LinkedView[], intent: NextQuestion['intent']): string | null {
  if (intent === 'team' || intent === 'workflow') return null;
  // To work it out, everybody writes an answer and then comments on the others.
  return timeWords(intent === 'council' ? [...views, ...views] : views);
}

/** What the owner should know before a question goes to linked AIs: where it goes, or how long it takes. */
export function sayBefore(question: NextQuestion, providers: readonly ProviderHealth[]): string | null {
  const views = askedOf(question.agents, providers);
  if (views.length === 0) return null;
  // Auto takes one of several, and which one is not known yet.
  const isOpen = question.intent === 'auto' && question.agents.length > 1;
  const where =
    sayCompanies(views, isOpen ? 'or' : 'and') ??
    (isOpen ? null : (sayTime(views, question.intent) ?? saySharing(views)));
  return [where, sayTeamwork(question, providers)].filter(Boolean).join(' ') || null;
}

/** Linked AIs that cannot be asked at all, because they were switched off or removed. Nothing is known before the first look. */
export const notLinked = (agents: readonly ProviderId[], providers: readonly ProviderHealth[]): LeftOut[] =>
  providers.length === 0
    ? []
    : linkedOnes(agents).flatMap((agent) => {
        const state = viewsOf([agent], providers)[0]?.state;
        if (state && state !== 'off' && state !== 'not_here') return [];
        return [{ agent, why: state ?? 'gone' }];
      });

/** What keeps a message from being sent, and who could be chosen instead. */
export interface Obstacle {
  words: string;
  choose?: ProviderId[];
}

/** Whoever chose a private AI is not given another one without a word. */
export function sayNotLinked(agents: readonly ProviderId[], providers: readonly ProviderHealth[]): Obstacle | null {
  const missing = notLinked(agents, providers);
  if (missing.length === 0) return null;
  const its = missing.length === 1 ? 'its' : 'their';
  return { words: `${joinNames(missing.map((one) => describeNotReady(one)))}. Nobody else is asked in ${its} place.` };
}

// ---------------------------------------------------------------------------------------------------------------------
// Auto with nobody to take
// ---------------------------------------------------------------------------------------------------------------------

/** Why Auto asks nobody although a linked AI could answer. Null when Auto has somebody, or when nobody can answer. */
export function whyNobodyByItself(providers: readonly ProviderHealth[]): Obstacle | null {
  if (chosenByItself(providers, 'auto').length > 0) return null;
  const ready = providers.filter((health) => health.enabled && health.ready).flatMap(({ linked }) => linked ?? []);
  if (ready.length === 0) return null;
  const away = ready.filter(({ state, byItself, onlyByHand }) => state === 'away' && byItself && !onlyByHand);
  // The money is no reason any more where the owner allowed it.
  const costly = ready.filter((view) => isCompany(view) && !isFree(view) && !away.includes(view));
  const [names, why] =
    costly.length > 0
      ? [costly, 'may cost money']
      : away.length > 0
        ? [away, away.length === 1 ? 'does not answer right now' : 'do not answer right now']
        : [ready, null];
  const who = joinNames(names.map(({ name }) => name));
  const it = names.length === 1 ? 'it' : 'them';
  const says = why ? `${who} ${why}, so Auto does not ask ${it} by itself.` : `Auto does not ask ${who} by itself.`;
  const canAllow = names.some(({ onlyByHand, state }) => !onlyByHand && state !== 'away');
  return {
    words: `${says} Choose ${it} yourself${canAllow ? ', or allow it on your Mac' : ''}.`,
    choose: ready.map(({ id }) => id),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// While it answers
// ---------------------------------------------------------------------------------------------------------------------

/** What is known of answers that are being written, by message. */
export type AnswerNotes = Record<string, Omit<MessageStage, 'messageId'>>;

/** `isStep`: of a workflow. Only a first answer and the plan of a team read just what the owner wrote. */
export function stageWords(stage: AnswerStage, kind: MessageKind, isStep = false): string {
  if (stage === 'loading') return 'Loading the model. This can take some minutes.';
  return !isStep && (kind === 'reply' || kind === 'team_plan') ? 'Reading your question.' : 'Reading.';
}

export const notesOf = (stages: Record<string, AnswerStage> = {}): AnswerNotes =>
  Object.fromEntries(Object.entries(stages).map(([id, stage]) => [id, { stage }]));

export const withNote = (notes: AnswerNotes, { messageId, ...news }: MessageStage): AnswerNotes => ({
  ...notes,
  [messageId]: { ...notes[messageId], ...news },
});

/** What becomes of the files of a folder with linked AIs: they cannot open it, so the app sends texts. */
export const sayFilesAsText = (agents: readonly ProviderId[], providers: readonly ProviderHealth[]): string[] =>
  viewsOf(agents, providers).map((view) =>
    isCompany(view)
      ? `${view.name} cannot open the folder. The app sends the texts of files to ${view.placeName}.`
      : `${view.name} cannot open the folder. The app sends it the files it needs as text.`,
  );

// ---------------------------------------------------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------------------------------------------------

/** What a linked AI has cost lately. Null for the four. */
export function sayMoney(
  id: ProviderId,
  providers: readonly ProviderHealth[],
  usage: UsageOverview | null | undefined,
): string | null {
  if (isBuiltIn(id)) return null;
  const price = viewsOf([id], providers)[0]?.price;
  const spent = usage?.providers.find(({ provider }) => provider === id)?.last7Days.costUsd ?? 0;
  if (price === 'unknown') return 'Price not known';
  if (spent > 0) return `${aboutMoney(spent).replace(/^./, (first) => first.toUpperCase())} in 7 days`;
  if (price === undefined) return null;
  return price === null || (price.fast === 0 && price.deep === 0) ? 'Costs nothing' : 'No costs in 7 days';
}

// ---------------------------------------------------------------------------------------------------------------------
// Below an answer
// ---------------------------------------------------------------------------------------------------------------------

/** Where an answer was written: `this Mac`, `your computer` or the company. */
export function whereItWas(asked: RunLinked[string] | undefined, health: ProviderHealth | undefined): string {
  const place = asked ?? health?.linked;
  return place ? shortWhere(place) : '';
}

/** A company answered, and nobody here knows what that costs. */
export const hasNoPrice = (
  { status, transportMode, estimatedCostUsd }: MessageRecord,
  asked: RunLinked[string] | undefined,
): boolean =>
  asked?.place === 'company' && status === 'completed' && transportMode === 'linked' && estimatedCostUsd == null;

/** What can be done after an error. A slow computer keeps what it has read, so the next try goes on from there. */
export function hintFor({ errorCode, agentId }: Pick<MessageRecord, 'errorCode' | 'agentId'>, resetsAtMs?: number): string {
  const isLinked = agentId && !isBuiltIn(agentId);
  if (isLinked && errorCode === ERROR_CODES.CLI_TIMEOUT_WALL) return 'Try again. It goes on where it stopped.';
  if (isLinked && (errorCode === ERROR_CODES.CLI_TIMEOUT_STALL || errorCode === ERROR_CODES.ACCESS_LOWERED)) return 'Tap Retry, or ask another agent.';
  return getActionHint(errorCode ?? ERROR_CODES.INTERNAL_ERROR, agentId ?? undefined, resetsAtMs);
}

const MISSED_WORDS: Record<Missed, string> = {
  older: 'only the last part of this conversation',
  files: 'only a part of the files',
  texts: 'shortened texts of the others',
  notes: 'only a part of your notes',
};

/** `Qwen saw only the last part of this conversation.` */
export const sayMissed = (name: string, missed: readonly Missed[] = []): string | null =>
  missed.length > 0 ? `${name} saw ${joinNames(unique(missed.map((one) => MISSED_WORDS[one])))}.` : null;
