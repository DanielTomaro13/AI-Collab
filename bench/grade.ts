export const ANSWER_KINDS = ['integer', 'fraction', 'date', 'text', 'list'] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];

export interface AnswerKey {
  kind: AnswerKind;
  value: string;
}

export interface Grade {
  /** `invalid`: a reply arrived but holds no answer in the requested form. */
  outcome: 'pass' | 'fail' | 'invalid';
  given: string | null;
  detail: string;
}

const ANSWER_LINE_RE = /^[\s>#*_`-]*ANSWER[*_`]*:(.*)$/gm;

function stripMarkup(raw: string): string {
  return raw.replace(/^[\s*_`"']+/, '').replace(/[\s*_`"']+$/, '').replace(/\.$/, '').replace(/[\s*_`"']+$/, '');
}

/**
 * Reads the value from the last line that starts with `ANSWER:`. Markdown
 * emphasis around the line is ignored; the word itself must be in capitals so
 * working notes such as "the answer: maybe 4" are never picked up.
 */
export function extractAnswer(text: string): string | null {
  const matches = [...text.matchAll(ANSWER_LINE_RE)];
  const last = matches[matches.length - 1];
  if (!last) return null;
  const value = stripMarkup(last[1] ?? '');
  return value.length > 0 ? value : null;
}

function normalizeText(raw: string): string {
  return raw.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Returns the comparable form of a value, or null when it is not of that kind at all. */
export function normalizeAnswer(kind: AnswerKind, raw: string): string | null {
  const value = raw.normalize('NFKC').replace(/\u2212/g, '-').trim();
  switch (kind) {
    case 'integer': {
      const digits = /^[+-]?\d{1,3}(,\d{3})+$/.test(value) ? value.replace(/,/g, '') : value;
      return /^[+-]?\d+$/.test(digits) ? BigInt(digits.replace(/^\+/, '')).toString() : null;
    }
    case 'fraction': {
      const match = /^([+-]?\d+)(?:\s*\/\s*(\d+))?$/.exec(value);
      if (!match) return null;
      const top = BigInt((match[1] ?? '').replace(/^\+/, '')).toString();
      return match[2] === undefined ? top : `${top}/${BigInt(match[2]).toString()}`;
    }
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
    case 'list': {
      const items = value.replace(/^\[|\]$/g, '').split(',').map((item) => normalizeText(stripMarkup(item)));
      return items.some((item) => item.length === 0) ? null : items.join(',');
    }
    case 'text':
      return normalizeText(value) || null;
  }
}

const KIND_LABELS: Record<AnswerKind, string> = {
  integer: 'a whole number',
  fraction: 'a fraction such as 3/4',
  date: 'a YYYY-MM-DD date',
  list: 'a comma-separated list',
  text: 'text',
};

/** Exact match after normalisation. There is no partial credit. */
export function gradeAnswer(key: AnswerKey, reply: string): Grade {
  const given = extractAnswer(reply);
  if (given === null) {
    return { outcome: 'invalid', given: null, detail: 'No "ANSWER:" line in the reply' };
  }
  const normalized = normalizeAnswer(key.kind, given);
  if (normalized === null) {
    return { outcome: 'invalid', given, detail: `The answer line is not ${KIND_LABELS[key.kind]}` };
  }
  return normalized === normalizeAnswer(key.kind, key.value)
    ? { outcome: 'pass', given, detail: 'Correct' }
    : { outcome: 'fail', given, detail: 'Wrong answer' };
}
