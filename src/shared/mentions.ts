import { PROVIDER_IDS, isAgentId, type LinkedId, type ProviderId } from './types.js';

const MENTION_REGEX = /(?:^|(?<=[\s([{"']))@(antigravity|claude|grok|codex|chatgpt|all)\b/gi;

/** What calls a linked AI, also one that is off or was removed: then the owner hears that, and nobody else answers. */
export interface LinkedMention {
  id: LinkedId;
  /** Lower case letters, digits and dashes. Where it stands twice, the first one counts. */
  short: string;
}

/** `study` and not the beginning of `study-room`. The longest comes first. */
const shortsOf = (linked: readonly LinkedMention[]): string =>
  `(?:${linked
    .map(({ short }) => short)
    .sort((a, b) => b.length - a.length)
    .join('|')})(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}])`;

const expressionFor = (linked: readonly LinkedMention[]): RegExp =>
  linked.length === 0
    ? MENTION_REGEX
    : new RegExp(`(?:^|(?<=[\\s([{"']))@(${shortsOf(linked)}|(?:antigravity|claude|grok|codex|chatgpt|all)\\b)`, 'giu');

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
 * fenced code blocks (``` ... ```), inline code (`...`), and email addresses. Linked AIs are called by their short
 * name. `@all` gives the four here; whoever asks adds the linked ones that are ready.
 */
export function parseMentions(input: string, linked: readonly LinkedMention[] = []): ParsedMentions {
  const stripped = blankOutCode(input);

  const found: ProviderId[] = [];
  const rawMentions: string[] = [];
  let hadAll = false;

  for (const match of stripped.matchAll(expressionFor(linked))) {
    const written = (match[1] ?? '').toLowerCase();
    const token = written === 'chatgpt' ? 'codex' : written;
    rawMentions.push(`@${token}`);
    if (token === 'all') {
      hadAll = true;
      for (const id of PROVIDER_IDS) {
        if (!found.includes(id)) found.push(id);
      }
    } else {
      const id = linked.find(({ short }) => short === token)?.id ?? token;
      // The expression also takes letters that only look like the ones of a name.
      if (isAgentId(id) && !found.includes(id)) found.push(id);
    }
  }

  return {
    mentionedAgents: found.length > 0 ? found : null,
    rawMentions,
    hadAll,
  };
}

/** “@claude and @grok: ”, but not the “@claude” of “@claude's list”, which belongs to the sentence. */
function namedFirst(linked: readonly LinkedMention[]): RegExp {
  const four = String.raw`(?:antigravity|claude|grok|codex|chatgpt|all)\b`;
  const named = `@${linked.length === 0 ? four : `(?:${shortsOf(linked)}|${four})`}(?!['’])`;
  return new RegExp(String.raw`^\s*(?:${named}[\s,:]*(?:(?:and|&)\s+(?=${named}))?)*`, linked.length === 0 ? 'i' : 'iu');
}

/** Whom a question begins with, and the question without that. “@all” means nobody in particular. */
export function splitMentions(
  input: string,
  linked: readonly LinkedMention[] = [],
): { agents: ProviderId[]; words: string } {
  const [start] = namedFirst(linked).exec(input)!;
  const { mentionedAgents, hadAll } = parseMentions(start, linked);
  return { agents: hadAll ? [] : (mentionedAgents ?? []), words: input.slice(start.length) };
}

/** The same text for another agent: the first mention becomes `name`, the others go away. */
export function mentionInstead(input: string, name: string, linked: readonly LinkedMention[] = []): string {
  const [first, ...others] = [...blankOutCode(input).matchAll(expressionFor(linked))];
  if (!first) return input;
  let text = input;
  for (const { index, 0: token } of others.reverse()) {
    text = text.slice(0, index) + text.slice(index + token.length).replace(/^[ \t]+/, '');
  }
  return `${text.slice(0, first.index)}@${name}${text.slice(first.index + first[0].length)}`;
}
