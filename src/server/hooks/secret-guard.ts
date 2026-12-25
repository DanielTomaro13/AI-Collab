import { z } from 'zod';
import { AppError, ERROR_CODES, getActionHint } from '../../shared/errors.js';
import type {
  BeforeTurnContext,
  BeforeTurnMutation,
  InterceptHookResult,
} from './registry.js';

export const SECRET_GUARD_MODES = ['block', 'redact', 'warn', 'off'] as const;
export type SecretGuardMode = (typeof SECRET_GUARD_MODES)[number];
export const SecretGuardModeSchema = z.enum(SECRET_GUARD_MODES);

export const SECRET_TYPES = [
  'anthropic_key',
  'openai_project_key',
  'openai_key',
  'xai_key',
  'google_api_key',
  'github_pat',
  'github_oauth',
  'github_fine_grained_pat',
  'aws_access_key',
  'pem_private_key',
] as const;
export type SecretType = (typeof SECRET_TYPES)[number];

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

interface SecretPatternRule {
  type: SecretType;
  regex: RegExp;
}

const PEM_BEGIN_REGEX = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_REGEX = /-----END [A-Z ]*PRIVATE KEY-----/g;

/**
 * Ordered from most-specific to least-specific so prefixes like `sk-ant-` and
 * `sk-proj-` are classified accurately before generic `sk-` keys.
 * All patterns are strictly linear-time (no nested quantifiers).
 */
const SECRET_RULES: readonly SecretPatternRule[] = [
  {
    type: 'anthropic_key',
    regex: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{10,}/g,
  },
  {
    type: 'openai_project_key',
    regex: /(?<![A-Za-z0-9_-])sk-proj-[A-Za-z0-9_-]{12,}/g,
  },
  {
    type: 'openai_key',
    regex: /(?<![A-Za-z0-9_-])sk-(?!ant-|proj-)[A-Za-z0-9_-]{20,}/g,
  },
  {
    type: 'xai_key',
    regex: /(?<![A-Za-z0-9_-])xai-[A-Za-z0-9_-]{12,}/g,
  },
  {
    type: 'google_api_key',
    regex: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g,
  },
  {
    type: 'github_pat',
    regex: /(?<![A-Za-z0-9_-])ghp_[A-Za-z0-9]{20,}/g,
  },
  {
    type: 'github_oauth',
    regex: /(?<![A-Za-z0-9_-])gho_[A-Za-z0-9]{20,}/g,
  },
  {
    type: 'github_fine_grained_pat',
    regex: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}/g,
  },
  {
    type: 'aws_access_key',
    regex: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  },
];

function scanPemPrivateKeys(text: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const beginRe = new RegExp(PEM_BEGIN_REGEX.source, 'g');
  let cursor = 0;

  while (cursor < text.length) {
    beginRe.lastIndex = cursor;
    const beginMatch = beginRe.exec(text);
    if (!beginMatch) {
      break;
    }

    const start = beginMatch.index;
    const afterBegin = start + beginMatch[0].length;

    const endRe = new RegExp(PEM_END_REGEX.source, 'g');
    endRe.lastIndex = afterBegin;
    const endMatch = endRe.exec(text);

    // Ensure no second BEGIN marker appears before the END marker.
    const nextBeginRe = new RegExp(PEM_BEGIN_REGEX.source, 'g');
    nextBeginRe.lastIndex = afterBegin;
    const nextBegin = nextBeginRe.exec(text);

    const end =
      endMatch && (!nextBegin || endMatch.index < nextBegin.index)
        ? endMatch.index + endMatch[0].length
        : afterBegin;

    matches.push({
      type: 'pem_private_key',
      start,
      end,
      length: end - start,
      redactionTag: '[REDACTED:pem_private_key]',
    });

    cursor = end;
  }

  return matches;
}

/**
 * Scans text for accidentally pasted API keys, tokens, and PEM private keys.
 * Returns non-overlapping sorted match metadata without ever returning raw secret values.
 */
export function scanForSecrets(text: string): SecretScanResult {
  if (!text) {
    return { hasSecrets: false, matches: [], types: [] };
  }

  const rawMatches: SecretMatch[] = [...scanPemPrivateKeys(text)];

  for (const rule of SECRET_RULES) {
    const re = new RegExp(rule.regex.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      rawMatches.push({
        type: rule.type,
        start,
        end,
        length: end - start,
        redactionTag: `[REDACTED:${rule.type}]`,
      });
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
export function createSecretGuardHook(mode: SecretGuardMode): SecretGuardHookFn {
  const validatedMode = SecretGuardModeSchema.parse(mode);

  return (ctx: BeforeTurnContext): InterceptHookResult<BeforeTurnMutation> => {
    if (validatedMode === 'off') {
      return { action: 'allow' };
    }

    const scan = scanForSecrets(ctx.prompt);
    if (!scan.hasSecrets) {
      return { action: 'allow' };
    }

    const typeList = scan.types.join(', ');
    const count = scan.matches.length;
    const plural = count === 1 ? 'secret' : 'secrets';

    if (validatedMode === 'block') {
      return {
        action: 'veto',
        code: ERROR_CODES.SECRET_DETECTED,
        message: `Blocked outbound prompt: detected ${count} potential ${plural} (${typeList}).`,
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
        notice: `Redacted ${count} potential ${plural} (${typeList}) before sending to providers.`,
      };
    }

    return {
      action: 'allow',
      notice: `Warning: detected ${count} potential ${plural} (${typeList}) in outbound prompt.`,
    };
  };
}

/**
 * Applies the outbound secret guardrail to stored user text (Room Briefs, profiles, retries).
 * Throws `AppError(SECRET_DETECTED)` in `block` mode; redacts in `redact` mode.
 */
export function applySecretGuardToStoredText(
  text: string,
  mode: SecretGuardMode,
): { text: string; notice?: string } {
  const hook = createSecretGuardHook(mode);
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
