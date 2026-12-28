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

/** The error for an API stream that ended normally without any answer text. */
export function blankApiReply(displayName: string): Extract<AdapterEvent, { type: 'error' }> {
  return {
    type: 'error',
    code: ERROR_CODES.API_UPSTREAM_ERROR,
    message: `${displayName} API finished without any answer text.`,
    retryable: true,
  };
}
