import { PROVIDER_IDS, type ProviderId } from './types.js';

const MENTION_REGEX = /(?:^|(?<=[\s([{"']))@(antigravity|claude|grok|codex|chatgpt|all)\b/gi;

/** The same text and length, with fenced code blocks and inline code spans left empty. */
const blankOutCode = (input: string) =>
  input
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));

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
  const stripped = blankOutCode(input);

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

/** “@claude and @grok: ”, but not the “@claude” of “@claude's list”, which belongs to the sentence. */
const NAMED = String.raw`@(?:antigravity|claude|grok|codex|chatgpt|all)\b(?!['’])`;
const NAMED_FIRST = new RegExp(String.raw`^\s*(?:${NAMED}[\s,:]*(?:(?:and|&)\s+(?=${NAMED}))?)*`, 'i');

/** Whom a question begins with, and the question without that. “@all” means nobody in particular. */
export function splitMentions(input: string): { agents: ProviderId[]; words: string } {
  const [start] = NAMED_FIRST.exec(input)!;
  const { mentionedAgents, hadAll } = parseMentions(start);
  return { agents: hadAll ? [] : (mentionedAgents ?? []), words: input.slice(start.length) };
}

/** The same text for another agent: the first mention becomes `name`, the others go away. */
export function mentionInstead(input: string, name: string): string {
  const [first, ...others] = [...blankOutCode(input).matchAll(MENTION_REGEX)];
  if (!first) return input;
  let text = input;
  for (const { index, 0: token } of others.reverse()) {
    text = text.slice(0, index) + text.slice(index + token.length).replace(/^[ \t]+/, '');
  }
  return `${text.slice(0, first.index)}@${name}${text.slice(first.index + first[0].length)}`;
}
