import { z } from 'zod';
import { AppError, ERROR_CODES, getActionHint } from '../../shared/errors.js';
import type {
  BeforeTurnContext,
  BeforeTurnMutation,
  InterceptHookResult,
} from './registry.js';
import { findPemKeys, isSample, SECRET_FORMATS, type SecretFormat } from './secret-patterns.js';

export const SECRET_GUARD_MODES = ['block', 'redact', 'warn', 'off'] as const;
export type SecretGuardMode = (typeof SECRET_GUARD_MODES)[number];
export const SecretGuardModeSchema = z.enum(SECRET_GUARD_MODES);

export type SecretType = (typeof SECRET_FORMATS)[number]['type'] | 'pem_private_key';

/** What to call each kind in a message to the owner. */
export const SECRET_LABELS = {
  pem_private_key: 'private key',
  ...Object.fromEntries(SECRET_FORMATS.map((f) => [f.type, f.label])),
} as Record<SecretType, string>;

export interface SecretMatch {
  type: SecretType;
  start: number;
  end: number;
  length: number;
  redactionTag: string;
}

export interface SecretScanResult {
  hasSecrets: boolean;
  matches: SecretMatch[];
  types: SecretType[];
}

const redactionTag = (type: SecretType): string => `[REDACTED:${type}]`;

/**
 * Scans text for accidentally pasted API keys, tokens, and PEM private keys.
 * Returns non-overlapping sorted match metadata without ever returning raw secret values.
 */
export function scanForSecrets(text: string): SecretScanResult {
  if (!text) {
    return { hasSecrets: false, matches: [], types: [] };
  }

  const rawMatches: SecretMatch[] = [];
  const add = (type: SecretType, start: number, end: number): void =>
    void rawMatches.push({ type, start, end, length: end - start, redactionTag: redactionTag(type) });

  for (const { start, end } of findPemKeys(text)) add('pem_private_key', start, end);
  for (const format of SECRET_FORMATS as readonly (SecretFormat & { type: SecretType })[]) {
    for (const match of text.matchAll(format.regex)) {
      const secret = match.groups?.secret ?? match[0];
      if (isSample(secret) || (format.looksReal && !format.looksReal(secret))) continue;
      const start = match.index + match[0].lastIndexOf(secret);
      add(format.type, start, start + secret.length);
    }
  }

  if (rawMatches.length === 0) {
    return { hasSecrets: false, matches: [], types: [] };
  }

  // Sort by start ascending, then longest match first so enclosing matches win.
  rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);

  const nonOverlapping: SecretMatch[] = [];
  let lastEnd = -1;
  for (const item of rawMatches) {
    if (item.start >= lastEnd) {
      nonOverlapping.push(item);
      lastEnd = item.end;
    }
  }

  const uniqueTypes: SecretType[] = [];
  const seen = new Set<SecretType>();
  for (const item of nonOverlapping) {
    if (!seen.has(item.type)) {
      seen.add(item.type);
      uniqueTypes.push(item.type);
    }
  }

  return {
    hasSecrets: nonOverlapping.length > 0,
    matches: nonOverlapping,
    types: uniqueTypes,
  };
}

/**
 * Replaces all detected secrets in `text` with `[REDACTED:<type>]`.
 */
export function redactSecrets(text: string): { redactedText: string; scan: SecretScanResult } {
  const scan = scanForSecrets(text);
  if (!scan.hasSecrets) {
    return { redactedText: text, scan };
  }

  let output = '';
  let cursor = 0;
  for (const match of scan.matches) {
    output += text.slice(cursor, match.start);
    output += match.redactionTag;
    cursor = match.end;
  }
  output += text.slice(cursor);

  return { redactedText: output, scan };
}

export type SecretGuardHookFn = (
  ctx: BeforeTurnContext,
) => InterceptHookResult<BeforeTurnMutation>;

/**
 * Creates the built-in `before_turn` outbound secret guardrail hook.
 *
 * - `'off'`: always allows without scanning.
 * - `'block'`: vetoes with `ERROR_CODES.SECRET_DETECTED` if any secret is detected.
 * - `'redact'`: replaces matched secrets with `[REDACTED:<type>]` and attaches a notice.
 * - `'warn'`: allows the turn unchanged and attaches a warning notice.
 */
export function createSecretGuardHook(mode: SecretGuardMode, what = 'This text'): SecretGuardHookFn {
  const validatedMode = SecretGuardModeSchema.parse(mode);

  return (ctx: BeforeTurnContext): InterceptHookResult<BeforeTurnMutation> => {
    if (validatedMode === 'off') {
      return { action: 'allow' };
    }

    const scan = scanForSecrets(ctx.prompt);
    if (!scan.hasSecrets) {
      return { action: 'allow' };
    }

    const found = [...new Set(scan.types.map((type) => SECRET_LABELS[type]))].join(', ');

    if (validatedMode === 'block') {
      return {
        action: 'veto',
        code: ERROR_CODES.SECRET_DETECTED,
        message: `${what} seems to contain a secret (${found}), so it was not sent.`,
        status: 422,
        retryable: false,
        actionHint: getActionHint(ERROR_CODES.SECRET_DETECTED),
      };
    }

    if (validatedMode === 'redact') {
      const { redactedText } = redactSecrets(ctx.prompt);
      return {
        action: 'allow',
        prompt: redactedText,
        notice: `${what} seemed to contain a secret (${found}). AI-Collab took it out before sending.`,
      };
    }

    return {
      action: 'allow',
      notice: `${what} seems to contain a secret (${found}). It was sent as it is.`,
    };
  };
}

/**
 * Applies the outbound secret guardrail to stored user text (Room Briefs, profiles, files, retries).
 * Throws `AppError(SECRET_DETECTED)` in `block` mode; redacts in `redact` mode.
 * `what` starts the message to the owner and names the text it is about.
 */
export function applySecretGuardToStoredText(
  text: string,
  mode: SecretGuardMode,
  what?: string,
): { text: string; notice?: string } {
  const hook = createSecretGuardHook(mode, what);
  const result = hook({
    threadId: 'stored-text',
    prompt: text,
    mode: 'parallel',
    quality: 'fast',
    selectedAgents: [],
  });

  if (result.action === 'veto') {
    throw new AppError({
      code: (result.code as typeof ERROR_CODES.SECRET_DETECTED) ?? ERROR_CODES.SECRET_DETECTED,
      message: result.message,
      status: result.status ?? 422,
      retryable: result.retryable ?? false,
      actionHint: result.actionHint,
    });
  }

  return {
    text: result.prompt ?? text,
    ...(result.notice ? { notice: result.notice } : {}),
  };
}
