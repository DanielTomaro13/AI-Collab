import type { MessageRecord } from '../../shared/types.js';
import { countWords } from '../../shared/workload.js';

/**
 * Plans, reviews and verdicts end with a JSON block for the app. The server takes it out when the
 * message is finished; while the text is still coming in, or when a block was written in an
 * unusual way, it is taken out here so nobody has to read it.
 */
const KINDS_WITH_TRAILER = new Set<MessageRecord['kind']>([
  'critique',
  'synthesis',
  'team_plan',
  'team_review',
  'team_converge',
]);

const TAG = 'ai-collab-';
const TAG_LINE = /^[\s>#*_`]*ai-collab-(?:plan|review|verdict)\b/i;
const FENCE = /^\s*(`{3,}|~{3,})\s*(.*)$/;
/** The fields these blocks start with, for one that lacks its tag. */
const FIRST_FIELD = /^\s*\{\s*["']?(?:goal|execution|criticalGap|gaps|stance|consensus)["']?\s*:/;

/** Lines after `from` that belong to the JSON object starting there; all of them when it never ends. */
function endOfObject(lines: string[], from: number): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (inString) {
        if (ch === '\\') c += 1;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
  }
  return lines.length;
}

function endOfFence(lines: string[], from: number, marker: string): number {
  for (let i = from + 1; i < lines.length; i += 1) {
    if (lines[i]!.trim().startsWith(marker) && FENCE.exec(lines[i]!)?.[2] === '') return i + 1;
  }
  return lines.length;
}

/** Splits a reply into the text for people and the JSON blocks for the app. */
export function splitTrailers(text: string, streaming: boolean): { visible: string; blocks: string[] } {
  if (!text.includes('{') && !text.includes('`') && !text.includes(TAG)) return { visible: text, blocks: [] };
  const lines = text.replace(/([^\n`])(`{3,}\s*ai-collab-)/gi, '$1\n$2').split('\n');
  const kept: string[] = [];
  const blocks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      const end = endOfFence(lines, i, fence[1]!);
      const body = lines.slice(i + 1, end).join('\n');
      const label = fence[2]!.trim().toLowerCase();
      const unfinished = streaming && end === lines.length && body.trim() === '';
      const mayBecomeTrailer = unfinished && (TAG.startsWith(label) || 'json'.startsWith(label));
      if (label.startsWith(TAG) || FIRST_FIELD.test(body)) blocks.push(body);
      else if (!mayBecomeTrailer) kept.push(...lines.slice(i, end));
      i = end;
    } else if (TAG_LINE.test(line)) {
      const start = lines.findIndex((l, at) => at >= i && l.includes('{'));
      const end = start === -1 ? lines.length : endOfObject(lines, start);
      blocks.push(lines.slice(i, end).join('\n'));
      i = end;
    } else if (FIRST_FIELD.test(line) || (line.trim() === '{' && FIRST_FIELD.test(`{${lines[i + 1] ?? ''}`))) {
      const end = endOfObject(lines, i);
      blocks.push(lines.slice(i, end).join('\n'));
      i = end;
    } else if (streaming && i === lines.length - 1 && /^\s*(\{.{0,24}|`{1,2})$/.test(line)) {
      i += 1;
    } else {
      kept.push(line);
      i += 1;
    }
  }
  if (blocks.length === 0 && kept.length === lines.length) return { visible: text, blocks };
  return { visible: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), blocks };
}

/** The tag on a line of its own, or right in front of its object. A sentence about the tag is neither. */
const REMEMBER_LINE = /^[\s>#*_`]*ai-collab-remember[\s*_`:]*(?:\{|$)/i;
const REMEMBER_FENCE = /^(?:json\s+)?ai-collab-remember\b/i;

/** The same in another dress, as a comment or a key for example. In a finished answer the Mac has taken it out. */
const REMEMBER_ODD =
  /(?:^|\n)(?:[ \t]*(?:`{3,}|~{3,})[ \t]*(?:json|xml|html)[ \t]*\n)?[^\p{L}\p{N}\n]*ai[-_\u2010-\u2015]collab[-_\u2010-\u2015]remember[^\p{L}\p{N}]*(?:wo?r?d?|words[^]*)?$/iu;

/**
 * An answer without the block that points at something to remember. All other JSON in an answer is for people. Where text
 * follows on the block of a finished answer, the answer is about such blocks and stays as it is.
 */
function withoutRemember(text: string, streaming: boolean): string {
  if (!/collab.remember/i.test(text)) return text;
  const lines = text.replace(/([^\n`])(`{3,}\s*(?:json\s+)?ai-collab-remember)/gi, '$1\n$2').split('\n');
  let i = 0;
  while (i < lines.length) {
    const own = FENCE.exec(lines[i]!);
    let next = i + 1;
    while (next < lines.length && !lines[next]!.trim()) next += 1;
    const inside = lines[next] ?? '';
    const isBlock = own
      ? REMEMBER_FENCE.test(own[2]!) || REMEMBER_LINE.test(inside)
      : REMEMBER_LINE.test(lines[i]!) &&
        (lines[i]!.includes('{') || /^\s*(?:\{|`{3}|~{3})/.test(inside) || (streaming && next === lines.length));
    // The tag can also stand above a fence.
    const fence = own ?? (isBlock ? FENCE.exec(inside) : null);
    const end = fence ? endOfFence(lines, own ? i : next, fence[1]!) : isBlock ? endOfObject(lines, i) : i + 1;
    if (isBlock) {
      const before = lines.slice(0, i).join('\n').trimEnd();
      const behind = lines.slice(end).join('\n').trim();
      if (!behind) return before;
      return streaming ? [before, withoutRemember(behind, true)].filter(Boolean).join('\n\n') : text;
    }
    i = end;
  }
  return streaming ? text.replace(REMEMBER_ODD, '') : text;
}

/** What a message says to people, without the JSON some kinds end with. */
export function visibleText(message: Pick<MessageRecord, 'kind' | 'content' | 'status'>): string {
  if (message.kind === 'reply') return withoutRemember(message.content, message.status === 'streaming');
  if (!KINDS_WITH_TRAILER.has(message.kind)) return message.content;
  return splitTrailers(message.content, message.status === 'streaming').visible;
}

export { countWords };

/** Puts the names of the agents where a critique says `proposal_A`, but not inside of code. */
export function namePeers(text: string, names: Record<string, string>): string {
  const nameOf = (letter: string) => names[`proposal_${letter}`] ?? `Proposal ${letter}`;
  return text
    .replace(/`[Pp]roposal[_ ]([A-Z])`/g, (_, letter: string) => nameOf(letter))
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/\b[Pp]roposal[_ ]([A-Z])\b/g, (_, letter: string) => nameOf(letter))
    )
    .join('');
}

/** An error message without the JSON some programs put into it; the sentence inside is kept. */
export function plainDetail(detail: string | null | undefined): string | null {
  if (!detail) return null;
  const start = detail.search(/[[{]\s*["[{]/);
  if (start === -1) return detail.trim() || null;
  const lead = detail.slice(0, start).replace(/[\s:,(–—-]+$/, '').trim();
  const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(detail)?.[1];
  let message = '';
  try {
    message = inner ? (JSON.parse(`"${inner}"`) as string) : '';
  } catch {
    // Not a readable sentence
  }
  if (message.includes('{')) message = '';
  return [lead, message].filter(Boolean).join(': ') || null;
}
