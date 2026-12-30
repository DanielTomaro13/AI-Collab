import { z } from 'zod';
import type { LinkedMention } from './mentions.js';
import { LinkedIdSchema, isBuiltIn, type LinkedId, type ProviderHealth, type ProviderId } from './types.js';
import { formatMoment } from './wording.js';

/** Where a linked AI answers. It follows from the address and never changes; another place is another AI. */
export const PLACES = ['this-mac', 'own-network', 'company'] as const;
export type Place = (typeof PLACES)[number];

/** `away`: its computer did not answer the last look. It can be asked all the same, because a sleeping one wakes up. */
export const LINKED_STATES = ['ready', 'off', 'not_here', 'away', 'key', 'no_credit', 'rest'] as const;
export type LinkedState = (typeof LINKED_STATES)[number];

export const MAX_LINKED = 8;
/** Tokens that a model takes in at once: to be linked at all, to work in a team, and to divide the work of one. */
export const LEAST_CONTEXT = 4_096;
export const TEAM_CONTEXT = 8_192;
export const LEAD_CONTEXT = 16_384;
export const TOKENS_PER_PAGE = 900;
/** What prices and times are given for. */
export const USUAL_ANSWER = { tokensIn: 3_000, tokensOut: 1_500 } as const;

/** Tokens in a second, as measured by the test on the Mac. */
export interface LinkedSpeed {
  reads: number;
  writes: number;
}

/** What every device learns about a linked AI. Never a path, a port, a key or a part of one. */
export interface LinkedView {
  id: LinkedId;
  name: string;
  /** What `@` calls it by. */
  short: string;
  /** Earlier short names. They still call it while nobody else has them. */
  earlier?: string[];
  letters: string;
  colour: LinkedColour;
  place: Place;
  /** `Ollama`, `mini.local` or `DeepSeek (api.deepseek.com)`. */
  placeName: string;
  /** Others hang on the same computer. They take turns. */
  sharesWith: LinkedId[];
  /** The company sends the question on to another one. */
  passesOn: boolean;
  models: { fast: string; deep: string };
  /** How much it takes in at once. */
  pages: number;
  seesPictures: boolean;
  worksInTeams: boolean;
  /** It may divide the work of a team. */
  canLead: boolean;
  /** Of a usual answer with Fast and with Deep, in dollars. Null: it costs nothing. */
  price: { fast: number; deep: number; asOf: number } | 'unknown' | null;
  speed: LinkedSpeed | null;
  /** The app may take it when none of the others can answer. */
  byItself: boolean;
  /**
   * Its address can belong to another computer in another network. So only the owner can choose it, whatever `byItself`
   * says: never Auto, `@all`, a stand-in, a free seat or a scheduled task.
   */
  onlyByHand: boolean;
  /** It passed its test on the Mac once. Before that nobody can switch it on. */
  isTested: boolean;
  isOn: boolean;
  state: LinkedState;
  untilMs?: number;
}

export type LinkedColour = 1 | 2 | 3;

/** One that was removed. The past keeps its name. */
export type GoneAi = Pick<LinkedView, 'id' | 'name' | 'short' | 'earlier' | 'letters' | 'colour'>;

export interface LinkedAnswer {
  ais: LinkedView[];
  gone: GoneAi[];
}

/** Answer of `GET /api/providers/health`. `linked` is only there once something was linked. */
export interface ProvidersAnswer {
  providers: ProviderHealth[];
  linked?: LinkedAnswer;
}

/** Body of `PATCH /api/linked/:id`. Everything else can only be changed on the Mac. */
export const LinkedPatchSchema = z.strictObject({ isOn: z.boolean() });

/** Companies that the screen named before a question was sent. */
export const ShownCompaniesSchema = z.array(LinkedIdSchema).max(MAX_LINKED);

/** What a linked AI does before the first word of an answer. */
export type AnswerStage = 'loading' | 'reading';
/** What did not fit into its question: older turns, the middle of files, texts of teammates, or notes and summary. */
export type Missed = 'older' | 'files' | 'texts' | 'notes';
/** Payload of the event `message.stage`. */
export interface MessageStage {
  messageId: string;
  stage?: AnswerStage;
  missed?: Missed[];
}
/** Payload of the event `provider.status` when it is about a linked AI. It has no `health`, which older apps would read. */
export interface LinkedStatus {
  provider: LinkedId;
  linked: LinkedView;
}

/** What a run keeps in `configSnapshot.linked`, so that it stays true where a question went. */
export type RunLinked = {
  [id: string]: Pick<LinkedView, 'name' | 'short' | 'place' | 'placeName'> & { model: string; missed?: Missed[] };
};
export const readRunLinked = (run: { configSnapshot?: Record<string, unknown> } | null | undefined): RunLinked =>
  (run?.configSnapshot?.linked as RunLinked | undefined) ?? {};

const NO_MODELS = { fast: '', deep: '' };

/** A linked AI in the form in which the four are known, for everything that chooses and shows agents. */
export function linkedHealth(view: LinkedView, now = Date.now()): ProviderHealth {
  const { id, state, untilMs = null } = view;
  return {
    provider: id,
    enabled: true,
    transport: 'linked',
    ready: state === 'ready' || state === 'away',
    authStatus: state === 'key' ? 'expired' : state === 'not_here' ? 'missing' : 'ok',
    circuitState:
      state === 'key' ? 'open_auth' : state === 'no_credit' ? 'open_quota' : state === 'rest' ? 'open_infra' : 'closed',
    resetsAtMs: state === 'no_credit' ? untilMs : null,
    cooldownUntilMs: state === 'rest' ? untilMs : null,
    hasApiFallback: false,
    capabilities: {
      supportsImages: view.seesPictures,
      supportsJsonSchema: false,
      access: { web: false, files: false, changes: true },
      models: view.models,
    },
    lastCheckedAt: now,
    linked: view,
  };
}

/** For an id that is not linked here (any more). */
export const goneHealth = (id: LinkedId, now = Date.now()): ProviderHealth => ({
  provider: id,
  enabled: false,
  transport: 'linked',
  ready: false,
  authStatus: 'missing',
  circuitState: 'closed',
  resetsAtMs: null,
  cooldownUntilMs: null,
  hasApiFallback: false,
  capabilities: { supportsImages: false, supportsJsonSchema: false, models: NO_MODELS },
  lastCheckedAt: now,
});

/**
 * Whom the app may take without being told, of those that can answer. This is the only rule for that: one of the four
 * if any can, then own computers, then companies. A company never stands in for somebody else.
 */
export function chosenByItself(all: readonly ProviderHealth[], why: 'auto' | 'stand-in'): ProviderHealth[] {
  const ready = all.filter((health) => health.enabled && health.ready);
  const four = ready.filter(({ provider }) => isBuiltIn(provider));
  if (four.length > 0) return four;
  const linked = ready.filter((health) => health.linked?.byItself && canComeAlong(health));
  const own = linked.filter((health) => !costsMoney(health));
  return own.length > 0 || why === 'stand-in' ? own : linked;
}

/** Whether an answer costs money: over the paid API of one of the four, or from a company that the owner linked. */
export const costsMoney = ({ transport, linked }: ProviderHealth): boolean =>
  transport === 'api' || linked?.place === 'company';
/** None of its answers costs anything: it runs at home, or its price is known to be 0. */
export const isFree = ({ price }: Pick<LinkedView, 'price'>): boolean =>
  price === null || (price !== 'unknown' && price.fast === 0 && price.deep === 0);
/** It answered the last look, and its address means the same computer everywhere. */
const canComeAlong = ({ linked }: ProviderHealth): boolean => linked?.state === 'ready' && !linked.onlyByHand;

/** Whom `@all` calls beside the four that are set up: own computers that are ready. */
export const calledByAll = (all: readonly ProviderHealth[]): ProviderHealth[] =>
  all.filter((health) => canComeAlong(health) && !costsMoney(health));

/** Whether a scheduled task may ask it, when the owner put it there. The app never spends money by itself. */
export const doesTasks = (view: Pick<LinkedView, 'place' | 'onlyByHand'>): boolean =>
  view.place !== 'company' && !view.onlyByHand;

/** Whether an agent may divide the work of a team. */
export const canLead = (health: ProviderHealth): boolean => health.linked?.canLead ?? true;

type Called = Pick<LinkedView, 'id' | 'short' | 'earlier'>;
/** Everything that `@` calls a linked AI by. Present names count before earlier ones, and those of removed AIs last. */
export function mentionsOf(ais: readonly Called[], gone: readonly Called[] = []): LinkedMention[] {
  const found = new Map<string, LinkedId>();
  const add = (id: LinkedId, short: string) => found.has(short) || found.set(short, id);
  for (const { id, short } of ais) add(id, short);
  for (const { id, earlier = [] } of ais) for (const short of earlier) add(id, short);
  for (const { id, short, earlier = [] } of gone) for (const one of [short, ...earlier]) add(id, one);
  return [...found].map(([short, id]) => ({ id, short }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------------------------------

/** Stands beside every linked AI that can be chosen. */
export const NO_WEB_SEARCH = 'No web search';

type Where = Pick<LinkedView, 'place' | 'placeName'>;

export function whereWords({ place, placeName }: Where): string {
  if (place === 'this-mac') return 'On this Mac';
  return place === 'own-network' ? `On another computer of yours (${placeName})` : placeName;
}

/** Where there is room for a few words only: `this Mac`, `your computer`, `DeepSeek`. */
export function shortWhere({ place, placeName }: Where): string {
  if (place === 'this-mac') return 'this Mac';
  return place === 'own-network' ? 'your computer' : placeName.replace(/ \([^()]*\)$/, '');
}

export function stateWords({ state, untilMs }: Pick<LinkedView, 'state' | 'untilMs'>, now = Date.now()): string {
  const until = untilMs ? ` until ${formatMoment(untilMs, now)}` : '';
  const words: Record<LinkedState, string> = {
    ready: 'Ready',
    off: 'Switched off',
    not_here: 'Not linked on this Mac',
    away: 'Does not answer right now',
    key: 'Needs a new key',
    no_credit: 'Has no credit left',
    rest: `Takes a short break${until}`,
  };
  return words[state];
}

/** `0.3 cents`, `$1.20` */
export function moneyWords(dollars: number): string {
  if (dollars >= 1) return `$${dollars.toFixed(2)}`;
  if (dollars === 0) return 'nothing';
  const cents = dollars * 100;
  if (cents < 0.1) return 'less than 0.1 cents';
  const shown = cents < 10 ? String(Number(cents.toFixed(1))) : cents.toFixed(0);
  return `${shown} ${shown === '1' ? 'cent' : 'cents'}`;
}

/** The same as a guess: `about 3 cents`, `less than 0.1 cents`. */
export const aboutMoney = (dollars: number): string => (dollars * 100 < 0.1 ? moneyWords(dollars) : `about ${moneyWords(dollars)}`);

export function costWords({ price }: Pick<LinkedView, 'price'>): string {
  if (price === null) return 'Costs nothing';
  if (price === 'unknown') return 'Price not known';
  const day = new Date(price.asOf).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const [fast, deep] = [aboutMoney(price.fast), aboutMoney(price.deep)];
  const what =
    price.fast === 0 && price.deep === 0
      ? 'Costs nothing'
      : `A usual answer costs ${fast}${fast === deep ? '' : `, with Deep ${deep}`}`;
  return `${what} (prices of ${day})`;
}

/** How long one answer takes, without waiting for a turn or for the model to load. Null while nobody measured the speed. */
export function secondsFor(view: Pick<LinkedView, 'speed' | 'pages'>, tokensIn: number = USUAL_ANSWER.tokensIn): number | null {
  if (!view.speed) return null;
  const { reads, writes } = view.speed;
  return Math.min(tokensIn, view.pages * TOKENS_PER_PAGE) / reads + USUAL_ANSWER.tokensOut / writes;
}

type Timed = Pick<LinkedView, 'id' | 'place' | 'sharesWith' | 'speed' | 'pages'>;
/**
 * `A long answer takes about 4 minutes on this Mac.`, or `3 long answers, one after the other, take about 9 minutes.` when
 * they hang on one computer. Nobody knows how long the answer will be, so it says which one it speaks of.
 * Null when it takes less than a minute or the speed is not known.
 */
export function timeWords(views: readonly Timed[], tokensIn?: number): string | null {
  const timed = views.flatMap((view) => {
    const seconds = secondsFor(view, tokensIn);
    return seconds === null ? [] : [{ view, seconds }];
  });
  // Computers work at the same time, so the slowest one counts.
  const groups = timed.map(({ view }) => timed.filter((other) => other.view === view || view.sharesWith.includes(other.view.id)));
  const lengthOf = (group: typeof timed) => group.reduce((sum, { seconds }) => sum + seconds, 0);
  const [longest] = groups.sort((a, b) => lengthOf(b) - lengthOf(a));
  if (!longest || lengthOf(longest) < 60) return null;
  const minutes = Math.round(lengthOf(longest) / 60);
  const time = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  if (longest.length > 1) return `${longest.length} long answers, one after the other, take about ${time}.`;
  return `A long answer takes about ${time} on ${longest[0]!.view.place === 'this-mac' ? 'this Mac' : 'your computer'}.`;
}

/** The linked ones among these. */
export const linkedOnes = (ids: Iterable<ProviderId>): LinkedId[] => [...ids].filter((id): id is LinkedId => !isBuiltIn(id));
