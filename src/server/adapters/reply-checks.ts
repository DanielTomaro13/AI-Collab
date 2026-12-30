import { ERROR_CODES } from '../../shared/errors.js';
import type { AdapterEvent, ProviderId } from '../../shared/types.js';
import type { Logger } from '../logger.js';

const MAX_TALLIED_KINDS = 20;
const MAX_KIND_CHARS = 40;

/** An HTTP 401, but not a source position such as `cli.js:401:12` or `line 401`. */
const HTTP_401_RE = /(?:status|code|error|http)["']?:\s?401\b(?!:\d)|(?<![\w)]:|\bline |[\d.,])401\b(?![:.,]\d)/i;

export function mentionsHttp401(text: string): boolean {
  return HTTP_401_RE.test(text);
}

const leaveOutZero = (text: string): string => text.replaceAll('\0', '');

/** Nobody can see the sign with the code 0, and the database reads a stored text only as far as the first one. */
export function withoutZero(event: AdapterEvent): AdapterEvent {
  if (event.type === 'text_delta' || event.type === 'thinking_delta') {
    return event.text.includes('\0') ? { ...event, text: leaveOutZero(event.text) } : event;
  }
  if (event.type !== 'done' || !`${event.fullText}${event.thinking}`.includes('\0')) return event;
  return { ...event, fullText: leaveOutZero(event.fullText), thinking: leaveOutZero(event.thinking) };
}

/** What the Gemini and xAI APIs add to their total besides the prompt and the answer: thinking. */
export function thinkingTokensIn(tokens: {
  input?: number;
  output?: number;
  total?: number;
}): number | undefined {
  const { input, output = 0, total } = tokens;
  return input === undefined || total === undefined ? undefined : Math.max(0, total - input - output);
}

/** Counts output lines the parser produced nothing from, by event type (never by content). */
export class UnreadEventTally {
  readonly counts: Record<string, number> = {};

  add(line: string): void {
    if (!line.trim()) return;
    let kind = 'not-json';
    try {
      const parsed = JSON.parse(line) as { type?: unknown; event?: unknown } | null;
      const raw = parsed?.type ?? parsed?.event;
      kind = typeof raw === 'string' ? raw.slice(0, MAX_KIND_CHARS) : 'untyped';
    } catch {
      // Not an event at all; counted as such.
    }
    if (Object.hasOwn(this.counts, kind) || Object.keys(this.counts).length < MAX_TALLIED_KINDS) {
      this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    }
  }
}

/** The error for a CLI that exited cleanly without any answer text. */
export function blankCliReply(
  provider: ProviderId,
  displayName: string,
  unread: UnreadEventTally,
  logger?: Logger,
): Extract<AdapterEvent, { type: 'error' }> {
  logger?.warn('cli_reply_without_text', { provider, unreadEvents: unread.counts });
  return {
    type: 'error',
    code: ERROR_CODES.CLI_PARSE_ERROR,
    message: `${displayName} finished without an answer that AI-Collab could read.`,
    retryable: true,
  };
}

/** Stop reasons, in any provider's wording, that come from the request and not from the service. */
const OUTPUT_LIMIT_REASONS = new Set(['max_tokens', 'length', 'model_context_window_exceeded']);
const DECLINED_REASONS = new Set([
  'refusal',
  'content_filter',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'spii',
]);

export function stoppedAtOutputLimit(stopReason: string): boolean {
  return OUTPUT_LIMIT_REASONS.has(stopReason.toLowerCase());
}

/**
 * The error for a model that did not finish its answer and said why, or null when `stopReason`
 * does not explain it. The provider itself worked, so this never counts against its circuit.
 */
export function modelNoAnswer(
  displayName: string,
  stopReason: string,
  hasText = false,
): Extract<AdapterEvent, { type: 'error' }> | null {
  const message = stoppedAtOutputLimit(stopReason)
    ? `${displayName} reached its output limit before ${hasText ? 'the answer was complete' : 'writing an answer'}.`
    : DECLINED_REASONS.has(stopReason.toLowerCase())
      ? hasText
        ? `${displayName} declined to go on, so the answer is incomplete.`
        : `${displayName} declined to answer and gave no text.`
      : null;
  return message === null
    ? null
    : { type: 'error', code: ERROR_CODES.MODEL_NO_ANSWER, message, retryable: true };
}

/** The error for an API stream that ended normally without any answer text. */
export function blankApiReply(
  displayName: string,
  stopReason: string,
): Extract<AdapterEvent, { type: 'error' }> {
  return (
    modelNoAnswer(displayName, stopReason) ?? {
      type: 'error',
      code: ERROR_CODES.API_UPSTREAM_ERROR,
      message: `${displayName} API finished without any answer text.`,
      retryable: true,
    }
  );
}

function inWords(ms: number): string {
  const [count, unit] = ms >= 120_000 ? [Math.round(ms / 60_000), 'minutes'] : [Math.round(ms / 1000), 'seconds'];
  return `${count} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

/** The error for an answer that was ended by the limit on silence, or by the one on the whole answer. */
export function ranOutOfTime(
  displayName: string,
  limit: 'wall' | 'stall',
  limitMs: number,
): Extract<AdapterEvent, { type: 'error' }> {
  return limit === 'wall'
    ? {
        type: 'error',
        code: ERROR_CODES.CLI_TIMEOUT_WALL,
        message: `${displayName} was stopped after ${inWords(limitMs)}, the longest an answer may take.`,
        retryable: true,
      }
    : {
        type: 'error',
        code: ERROR_CODES.CLI_TIMEOUT_STALL,
        message: `${displayName} was stopped because it sent nothing for ${inWords(limitMs)}.`,
        retryable: true,
      };
}

/** Takes folder names of the Mac out of a message that a CLI wrote. */
export function withoutPaths(text: string): string {
  return text.replace(/(^|[\s"'`(])(?:\/[^\s"'`:)/]+){2,}/g, '$1<path>');
}
