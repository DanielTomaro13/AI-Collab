import type { MessageRecord } from '../../shared/types.js';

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

/** What a message says to people, without the JSON some kinds end with. */
export function visibleText(message: Pick<MessageRecord, 'kind' | 'content' | 'status'>): string {
  if (!KINDS_WITH_TRAILER.has(message.kind)) return message.content;
  return splitTrailers(message.content, message.status === 'streaming').visible;
}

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

export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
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
