import { PROVIDER_IDS, type ProviderId } from './types.js';

const MENTION_REGEX = /(?:^|(?<=[\s([{"']))@(antigravity|claude|grok|codex|chatgpt|all)\b/gi;

export interface ParsedMentions {
  /** Deduplicated agents in order of mention, or null if no valid mentions found */
  mentionedAgents: ProviderId[] | null;
  /** Prompt with leading/standalone mention tokens optionally preserved for readability */
  rawMentions: string[];
  hadAll: boolean;
}

/**
 * Parses @antigravity, @claude, @grok, @codex (or @chatgpt), and @all mentions strictly outside
 * fenced code blocks (``` ... ```), inline code (`...`), and email addresses.
 */
export function parseMentions(input: string): ParsedMentions {
  // Strip fenced code blocks and inline code spans before scanning
  const stripped = input
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));

  const found: ProviderId[] = [];
  const rawMentions: string[] = [];
  let hadAll = false;

  let match: RegExpExecArray | null;
  MENTION_REGEX.lastIndex = 0;

  while ((match = MENTION_REGEX.exec(stripped)) !== null) {
    const written = (match[1] ?? '').toLowerCase();
    const token = written === 'chatgpt' ? 'codex' : written;
    rawMentions.push(`@${token}`);
    if (token === 'all') {
      hadAll = true;
      for (const id of PROVIDER_IDS) {
        if (!found.includes(id)) found.push(id);
      }
    } else if ((PROVIDER_IDS as readonly string[]).includes(token)) {
      const id = token as ProviderId;
      if (!found.includes(id)) found.push(id);
    }
  }

  return {
    mentionedAgents: found.length > 0 ? found : null,
    rawMentions,
    hadAll,
  };
}
