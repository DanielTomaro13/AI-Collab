import { ERROR_CODES, type ErrorCode } from '../../shared/errors.js';
import { TOKENS_PER_PAGE } from '../../shared/linked.js';
import type { AdapterEvent } from '../../shared/types.js';
import { parseRetryAfterMs } from '../adapters/api-replies.js';
import { withoutPaths } from '../adapters/reply-checks.js';
import { isUnproven, type SafeResponse } from '../connections/safe-fetch.js';
import { oneLine } from '../connections/tools.js';
import { ServiceError } from '../connections/types.js';
import { scrubKey } from './permit.js';
import { BrokenAnswer, errorIn } from './stream.js';
import type { LinkedAi, Permit } from './types.js';

/** Why a linked AI gave no answer, or not the whole of it. */
export type Reason =
  | 'away'
  /** Another certificate, another address, or another host that writes. */
  | 'elsewhere'
  | 'no-model'
  | 'still-loading'
  | 'slow-load'
  | 'no-memory'
  | 'too-long'
  | 'key'
  | 'no-credit'
  | 'pause'
  | 'content'
  | 'picture'
  | 'broke-off'
  /** It did not like something in the form of the question. */
  | 'form'
  | 'other';

export interface Problem {
  reason: Reason;
  /** What the server says, clean and short, to be shown as a quotation. */
  words?: string;
  /** When it wants to be asked again, in milliseconds from now. */
  waitMs?: number;
  /** Tokens for an answer that the credit is still enough for. */
  affords?: number;
}

/** An answer that is none, or the end of one. The adapter decides whether it helps to ask again. */
export class Trouble extends Error {
  constructor(readonly problem: Problem) {
    super(problem.reason);
  }
}

const WORDS_CHARS = 200;

const TOO_LONG =
  /maximum context length|context[ _]length[ _]exceeded|exceeds? the (?:context window|available context size|maximum)|context size has been exceeded|longer than the (?:maximum )?context|reduce the length|prompt is too long|input is too long|range of input length/i;
const NO_CREDIT =
  /\b1113\b|insufficient_quota|exceeded_current_quota|arrearage|freetieronly|insufficient (?:balance|credit|fund)|credit balance|\b(?:no|not enough|more) credits?\b/i;
const CONTENT = /data_?inspection_?failed|content_?filter|content_?policy|inappropriate content/i;
const BAD_KEY = /api key (?:not valid|expired)|(?:incorrect|invalid|expired) api key/i;
const NO_MODEL = /model\b.*\b(?:not found|not exist|not available)|model_?not_?found|invalid model name|unknown model/i;
const PICTURE = /image input is not supported|does ?n[o']t support (?:image|multimodal|vision)|not support multimodal/i;
const AFFORDS = /can only afford (\d{1,7})\b/i;

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** The words of a refusal. Some services put them beside an error, and some programs into `detail`. */
function saidIn(body: unknown): string | null {
  const { message, detail } = (body ?? {}) as { message?: unknown; detail?: unknown };
  const first: unknown = Array.isArray(detail) ? (detail[0] as { msg?: unknown } | undefined)?.msg : detail;
  return errorIn(body) ?? [message, first].find((words) => typeof words === 'string') ?? null;
}

/** Without the key, folders and the rest of a log. */
export function cleanWords(permit: Pick<Permit, 'key'>, words: string): string {
  // Once more behind that, because signs that nobody sees can stand in a key.
  const seen = oneLine(withoutPaths(scrubKey(permit, words)), WORDS_CHARS * 10);
  return oneLine(scrubKey(permit, seen), WORDS_CHARS);
}

/** What an answer other than 200 means. `all`: the body as it came, because the short codes stand beside the words. */
export function problemIn(
  permit: Pick<Permit, 'key' | 'place'>,
  { status, headers }: Pick<SafeResponse, 'status' | 'headers'>,
  all: string,
): Problem {
  const said = saidIn(parsed(all));
  const words = said && cleanWords(permit, said);
  const problem = (reason: Reason, more: Omit<Problem, 'reason'> = {}): Problem => ({ reason, ...(words ? { words } : {}), ...more });
  const isRefusal = [400, 413, 422].includes(status);

  if (status === 503 && /loading model/i.test(all)) return problem('still-loading');
  if (status === 402 || ([400, 403, 429].includes(status) && NO_CREDIT.test(all))) {
    const affords = Number(AFFORDS.exec(all)?.[1]);
    return problem('no-credit', affords > 0 ? { affords } : {});
  }
  if ((isRefusal || status === 500) && TOO_LONG.test(all)) return problem('too-long');
  if ((isRefusal || status === 403) && CONTENT.test(all)) return problem('content');
  if (status === 401 || status === 403 || (status === 400 && BAD_KEY.test(all))) return problem('key');
  if (isRefusal || status === 500) {
    if (PICTURE.test(all)) return problem('picture');
    if (NO_MODEL.test(all)) return problem('no-model');
  }
  // On an own computer another program can lie behind the same port, and it does not know the path.
  if (status === 404) return problem(said === null && permit.place !== 'company' ? 'elsewhere' : 'no-model');
  if (status === 413) return problem('too-long');
  if ([429, 502, 503, 529].includes(status)) {
    const until = parseRetryAfterMs(String(headers['retry-after'] ?? ''));
    return problem('pause', until === undefined ? {} : { waitMs: Math.max(0, until - Date.now()) });
  }
  if (status === 500 && /memory/i.test(all)) return problem('no-memory');
  return problem(isRefusal ? 'form' : 'other');
}

/**
 * What went wrong while an answer was asked for or read. `wasSent`: the other side may have read the question, so it is
 * not simply away.
 */
export function problemOf(error: unknown, permit: Pick<Permit, 'key' | 'place'>, wasSent: boolean): Problem {
  if (error instanceof Trouble) return error.problem;
  if (error instanceof BrokenAnswer) {
    if (error.why === 'passes-on') return { reason: 'elsewhere' };
    if (error.why !== 'error') return { reason: 'broke-off' };
    // In the middle of an answer only a few of them mean something of their own.
    const problem = problemIn(permit, { status: 500, headers: {} }, JSON.stringify({ error: error.words }));
    return ['too-long', 'no-memory', 'picture'].includes(problem.reason) ? problem : { ...problem, reason: 'broke-off' };
  }
  if (error instanceof ServiceError) {
    if (error.kind === 'refused' || isUnproven(error)) return { reason: 'elsewhere' };
    return { reason: error.kind === 'away' && !wasSent ? 'away' : 'broke-off' };
  }
  throw error;
}

export type ErrorEvent = Extract<AdapterEvent, { type: 'error' }>;

const DAY_MS = 24 * 60 * 60_000;

/** A server can name any time. Nobody plans with one that is over a day away or that cannot be. */
const inTime = (ms: number | undefined): string => {
  if (ms === undefined || !(ms >= 1_000)) return 'in a minute';
  if (ms > DAY_MS) return 'later';
  const seconds = Math.ceil(ms / 1_000);
  if (seconds < 120) return `in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 120 ? `in ${minutes} minutes` : `in ${Math.ceil(minutes / 60)} hours`;
};

/** For the owner. `room`: tokens that it takes in at once. */
export function wordsFor(
  { reason, words, waitMs }: Problem,
  ai: Pick<LinkedAi, 'name' | 'place' | 'placeName' | 'choice'>,
  { model, room, hasKey }: { model: string; room: number; hasKey: boolean },
): ErrorEvent {
  const { name, place, placeName } = ai;
  // The program or the computer, and not the name that the owner gave to a model there.
  const who = place === 'company' ? name : placeName;
  const event = (code: ErrorCode, message: string, o: { retryable?: true; quotes?: true } = {}): ErrorEvent => ({
    type: 'error',
    code,
    message: o.quotes && words ? `${message} ${who} says: “${words}”` : message,
    retryable: o.retryable === true,
  });
  switch (reason) {
    case 'away':
      if (place === 'company') return event(ERROR_CODES.AI_AWAY, `${name} could not be reached.`, { retryable: true });
      return event(
        ERROR_CODES.AI_AWAY,
        place === 'this-mac'
          ? `${placeName} is not open on your Mac. Open it, then try again.`
          : `${placeName} does not answer. Is that computer on and awake?`,
      );
    case 'elsewhere':
      return event(
        ERROR_CODES.API_UPSTREAM_ERROR,
        `This address does not lead to ${who} any more, so the app stopped. Look at it on your Mac.`,
      );
    case 'no-model':
      return event(ERROR_CODES.CLI_MODEL_UNAVAILABLE, `The model ${model} is not there any more. Choose another one on your Mac.`);
    case 'still-loading':
    case 'slow-load':
      return event(ERROR_CODES.CLI_TIMEOUT_STALL, 'The model was not loaded after 10 minutes. Try a smaller one.');
    case 'no-memory':
      return event(ERROR_CODES.API_UPSTREAM_ERROR, 'There is not enough memory for this model. Choose a smaller one, or fewer pages.');
    case 'too-long': {
      const pages = Math.max(1, Math.round(room / TOKENS_PER_PAGE));
      return event(
        ERROR_CODES.CONTEXT_BUDGET_EXCEEDED,
        `This is too long for ${name}. It takes in about ${pages} ${pages === 1 ? 'page' : 'pages'} at once.`,
      );
    }
    case 'key':
      return event(
        ERROR_CODES.API_AUTH_INVALID,
        (hasKey ? `${who} did not accept the key. Enter a new one` : `${who} wants a key. Enter it`) +
          ' on your Mac: npm run ais' +
          (ai.choice === 'qwen' ? '. A key works only in its own region.' : ''),
      );
    case 'no-credit':
      return event(ERROR_CODES.API_QUOTA_EXCEEDED, `There is no credit left at ${who}. Top it up there.`, { quotes: true });
    case 'pause':
      return {
        ...event(ERROR_CODES.API_RATE_LIMITED, `${who} wants a pause. Try again ${inTime(waitMs)}.`, { retryable: true, quotes: true }),
        ...(waitMs !== undefined && waitMs >= 0 && waitMs <= DAY_MS ? { resetsAtMs: Date.now() + waitMs } : {}),
      };
    case 'content':
      return event(ERROR_CODES.MODEL_NO_ANSWER, `${name} refused to answer this.`, { quotes: true });
    case 'picture':
      return event(ERROR_CODES.PROVIDER_UNAVAILABLE, `${name} cannot look at pictures.`);
    case 'broke-off':
      return event(ERROR_CODES.API_UPSTREAM_ERROR, `The answer of ${name} broke off.`, { quotes: true });
    case 'form':
      return event(ERROR_CODES.VALIDATION_ERROR, `${who} did not accept the question.`, { quotes: true });
    case 'other':
      return event(ERROR_CODES.API_UPSTREAM_ERROR, `${who} could not answer.`, { quotes: true });
  }
}
