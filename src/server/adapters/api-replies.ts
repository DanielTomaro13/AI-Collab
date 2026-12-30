import { ERROR_CODES } from '../../shared/errors.js';
import { SafeModelIdSchema, type AdapterEvent, type AdapterTurnRequest } from '../../shared/types.js';
import type { AppConfig, ProviderConfig } from '../config.js';
import { modelNoAnswer, stoppedAtOutputLimit } from './reply-checks.js';
import { asRecord } from './tool-use.js';

type ErrorEvent = Extract<AdapterEvent, { type: 'error' }>;

const MAX_PROVIDER_MESSAGE_CHARS = 300;

/** The model name to send to a paid API. `aliases` turns names only the CLI knows into API names. */
export function apiModelId(
  provider: ProviderConfig,
  req: Pick<AdapterTurnRequest, 'quality' | 'modelOverride'>,
  aliases: Readonly<Record<string, string>> = {},
): string {
  const id = SafeModelIdSchema.parse(
    req.modelOverride ?? provider.apiModels?.[req.quality] ?? provider.models[req.quality],
  );
  return aliases[id.toLowerCase()] ?? id;
}

export function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Date.now() + Math.ceil(seconds * 1000);
  const dateMs = Date.parse(trimmed);
  return Number.isFinite(dateMs) && dateMs > Date.now() ? dateMs : undefined;
}

/** What the provider itself says went wrong, or an empty string. Web pages of a proxy are left out. */
export function providerMessage(bodyText: string): string {
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return '';
  }
  const record = asRecord(Array.isArray(body) ? body[0] : body);
  const error = record?.error;
  const message = typeof error === 'string' ? error : (asRecord(error)?.message ?? record?.message);
  if (typeof message !== 'string') return '';
  const clean = message.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${clean.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}…`
    : clean;
}

const NO_CREDIT_RE = /credit balance|\b(?:no|any|enough|insufficient) credits?\b/i;
const BAD_KEY_RE = /\bapi key (?:not valid|expired)|(?:incorrect|invalid|expired) api key/i;

/** The error for an answer other than HTTP 200, with the provider's own explanation. */
export function apiHttpError(
  apiName: string,
  response: Pick<Response, 'status' | 'headers'>,
  bodyText: string,
  quotaRe: RegExp,
): ErrorEvent {
  const { status } = response;
  const reason = providerMessage(bodyText);
  const error = (code: string, what: string, retryable: boolean): ErrorEvent => ({
    type: 'error',
    code,
    message: `${apiName} API ${what} (HTTP ${status})${reason ? `: ${reason}` : '.'}`,
    retryable,
  });

  if (status === 402 || NO_CREDIT_RE.test(reason)) {
    return error(ERROR_CODES.API_QUOTA_EXCEEDED, 'account has no credit left', false);
  }
  if (status === 401 || status === 403 || BAD_KEY_RE.test(reason)) {
    return error(ERROR_CODES.API_AUTH_INVALID, 'authentication failed', false);
  }
  if (status === 429 || status === 529) {
    const isQuota = quotaRe.test(bodyText);
    const resetsAtMs = parseRetryAfterMs(response.headers.get('retry-after'));
    return {
      ...error(
        isQuota ? ERROR_CODES.API_QUOTA_EXCEEDED : ERROR_CODES.API_RATE_LIMITED,
        status === 529 ? 'is overloaded' : 'limit reached',
        !isQuota,
      ),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    };
  }
  if (status === 404) return error(ERROR_CODES.CLI_MODEL_UNAVAILABLE, 'does not know this model', false);
  // The request itself was refused, for example because it is too long. The service is fine.
  if (status === 400 || status === 413 || status === 422) {
    return error(ERROR_CODES.VALIDATION_ERROR, 'refused the request', false);
  }
  return error(ERROR_CODES.API_UPSTREAM_ERROR, 'error', status >= 500);
}

const CUT_OFF_NOTE = '_The answer stops here because it reached its length limit. Ask for the rest to continue._';

type AnswerWanted = Pick<AdapterTurnRequest, 'jsonSchema' | 'maxOutputTokens'>;
type AnswerRoom = Pick<AppConfig, 'maxOutputTokens'>;

/** A caller with a small limit of its own, or with a format, can only use a complete text. */
function needsWholeText(req: AnswerWanted, config: AnswerRoom): boolean {
  return (
    req.jsonSchema !== undefined ||
    (req.maxOutputTokens !== undefined && req.maxOutputTokens < config.maxOutputTokens)
  );
}

/**
 * Checks how an answer ended that has some text. `error` when it cannot stand as it is, `note` when
 * the reader has to be told that it is incomplete, nothing when it is complete.
 */
export function howReplyEnded(
  displayName: string,
  reply: { text: string; stopReason: string; closed: boolean },
  req: AnswerWanted,
  config: AnswerRoom,
): { error?: ErrorEvent; note?: string } {
  if (!reply.stopReason && !reply.closed) {
    return {
      error: {
        type: 'error',
        code: ERROR_CODES.API_UPSTREAM_ERROR,
        message: `The connection to the ${displayName} API ended before the answer was complete.`,
        retryable: true,
      },
    };
  }
  const error = modelNoAnswer(displayName, reply.stopReason, true);
  if (!error) return {};
  if (!stoppedAtOutputLimit(reply.stopReason) || needsWholeText(req, config)) return { error };
  // A note inside an open code block would look like code.
  const fences = reply.text.match(/^\s*```/gm)?.length ?? 0;
  return { note: `${fences % 2 === 1 ? '\n```' : ''}\n\n${CUT_OFF_NOTE}` };
}
