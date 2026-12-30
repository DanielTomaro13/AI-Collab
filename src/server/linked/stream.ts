import { asRead } from '../connections/as-read.js';
import { TAKEN } from '../connections/keys.js';
import { scrubKey } from './permit.js';

type Json = Record<string, unknown>;

/** What a server says that it counted. Numbers that cannot be are left out. */
export interface Counted {
  /** Tokens of the whole question, also those that it had read before. */
  input?: number;
  /** Tokens of the answer, without thinking where the server tells them apart. */
  output?: number;
  thinking?: number;
  cached?: number;
  /** What the service itself says that it costs. */
  costUsd?: number;
}
/** What it read and wrote for this answer alone, and how long that took. */
export interface Timing {
  read: number;
  readMs: number;
  written: number;
  writeMs: number;
}
export type AnswerPart = { kind: 'thinking' | 'text'; text: string };

/** Why an answer is not complete. `words` are those of the server and still have to be cleaned. */
export class BrokenAnswer extends Error {
  constructor(
    readonly why: 'broke-off' | 'too-long' | 'error' | 'passes-on',
    readonly words = '',
  ) {
    super(why);
  }
}

export const STREAM_LIMITS = {
  /** One line, unless the whole answer comes at once. */
  lineBytes: 1_000_000,
  wholeBytes: 16_000_000,
  streamBytes: 64_000_000,
  /** Text and thinking together. */
  chars: 2_000_000,
  tokens: 10_000_000,
} as const;

/** What some services call it otherwise. */
const USUAL_ENDINGS = new Map([['model_length', 'length'], ['max_tokens', 'length'], ['sensitive', 'content_filter']]);

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isObject(value) ? value : {});
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
/** Signs that steer a machine. Nobody can see them, and a text can end for its reader where the first one stands. */
const STEERS = /(?![\t\n\r])\p{Cc}/gu;
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const tokens = (value: unknown): number | undefined =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= STREAM_LIMITS.tokens ? (value as number) : undefined;
const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Leaves out what is not known, so that a later piece can add to it. */
const known = <T extends object>(values: T): Partial<T> =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;

function countedIn(piece: Json, choice: Json): Counted {
  const usage = [piece.usage, choice.usage, objectOf(piece.x_groq).usage].find(isObject);
  if (!usage) {
    return known({
      input: tokens(piece.prompt_eval_count),
      output: tokens(piece.eval_count),
      cached: tokens(piece.prompt_eval_cached_count),
    });
  }
  const written = tokens(usage.completion_tokens);
  const thinking = tokens(objectOf(usage.completion_tokens_details).reasoning_tokens) ?? 0;
  const isApart = written !== undefined && thinking > 0 && thinking <= written;
  return known({
    input: tokens(usage.prompt_tokens),
    output: isApart ? written - thinking : written,
    thinking: isApart ? thinking : undefined,
    cached: tokens(objectOf(usage.prompt_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens),
    costUsd: isAmount(usage.cost) ? usage.cost : undefined,
  });
}

/** Ollama counts in billionths of a second, llama.cpp in thousandths. */
function timingIn(piece: Json, { cached = 0 }: Counted): Timing | null {
  const own = objectOf(piece.timings);
  const nano = (value: unknown) => (typeof value === 'number' ? value / 1e6 : 0);
  const [read, readMs, written, writeMs] = isObject(piece.timings)
    ? [own.prompt_n, own.prompt_ms, own.predicted_n, own.predicted_ms]
    : [(tokens(piece.prompt_eval_count) ?? 0) - cached, nano(piece.prompt_eval_duration), piece.eval_count, nano(piece.eval_duration)];
  return isAmount(readMs) && isAmount(writeMs) ? { read: tokens(read) ?? 0, readMs, written: tokens(written) ?? 0, writeMs } : null;
}

/** Some services send lists: `{ type: 'text', text }` and `{ type: 'thinking', thinking }`, which can hold one more such list. */
function wordsIn(content: unknown, isInner = false): { thinking: string; text: string } {
  if (!Array.isArray(content)) return { thinking: '', text: textOf(content) };
  const parts = content.filter(isObject);
  const joined = (kind: 'text' | 'thinking') =>
    parts.map((part) => (part.type === kind ? textOf(part[kind]) || (isInner ? '' : wordsIn(part[kind], true).text) : '')).join('');
  return { thinking: joined('thinking'), text: joined('text') };
}

/** The words of an error, in the shapes in which servers send it. Null: this is none. */
export function errorIn(body: unknown): string | null {
  const piece = objectOf(Array.isArray(body) ? body[0] : body);
  const { error } = piece;
  if (!error && piece.object !== 'error') return null;
  const words = textOf(error) || textOf(objectOf(error).message) || textOf(piece.message);
  return words || 'An error without words.';
}

const OPENS = '<think>';
const CLOSES = '</think>';

/** How many signs at the end of a text may be the beginning of `mark`. */
function begunAtEnd(text: string, mark: string): number {
  for (let length = Math.min(mark.length - 1, text.length); length > 0; length -= 1) {
    if (mark.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

/** Whether somebody writes about the mark at this place and does not use it. */
function isQuoted(text: string, at: number): boolean {
  const before = text.slice(0, at);
  return /[`'"]$/.test(before) || (before.match(/^\s*```/gm)?.length ?? 0) % 2 === 1;
}

/** Parts thinking from the answer where a server leaves both in one text, however the text is cut into pieces. */
class ThinkingInText {
  private at: 'start' | 'inside' | 'behind' | 'text' = 'start';
  /** Not handed on yet, because a mark may have begun in it. */
  private held = '';
  /** The text so far while a mark can still turn it into thinking. */
  private sofar: string | null = '';

  /** `isBefore`: all text that came before this part was thinking. */
  push(more: string, isEnd = false): Array<AnswerPart & { isBefore?: true }> {
    this.held += more;
    const parts: Array<AnswerPart & { isBefore?: true }> = [];
    const take = (chars: number): string => {
      const taken = this.held.slice(0, chars);
      this.held = this.held.slice(chars);
      return taken;
    };
    for (;;) {
      if (this.at === 'start') {
        const begun = this.held.trimStart();
        if (!isEnd && OPENS.startsWith(begun)) return parts;
        this.at = begun.startsWith(OPENS) ? 'inside' : 'text';
        if (this.at === 'inside') this.held = begun.slice(OPENS.length);
      } else if (this.at === 'inside') {
        const end = this.held.indexOf(CLOSES);
        const chars = end >= 0 ? end : this.held.length - (isEnd ? 0 : begunAtEnd(this.held, CLOSES));
        parts.push({ kind: 'thinking', text: take(chars) });
        if (end < 0) return parts;
        take(CLOSES.length);
        this.at = 'behind';
      } else if (this.at === 'behind') {
        this.held = this.held.trimStart();
        if (this.held === '') return parts;
        this.at = 'text';
        this.sofar = null;
      } else {
        if (this.sofar === null) {
          parts.push({ kind: 'text', text: take(this.held.length) });
          return parts;
        }
        const end = this.held.indexOf(CLOSES);
        const chars = end >= 0 ? end : this.held.length - (isEnd ? 0 : begunAtEnd(this.held, CLOSES));
        const text = take(chars);
        this.sofar += text;
        if (end >= 0 && !isQuoted(this.sofar, this.sofar.length)) {
          parts.push({ kind: 'thinking', text, isBefore: true });
          take(CLOSES.length);
          this.at = 'behind';
          continue;
        }
        parts.push({ kind: 'text', text });
        if (end < 0) return parts;
        const mark = take(CLOSES.length);
        this.sofar += mark;
        parts.push({ kind: 'text', text: mark });
      }
    }
  }

  /** The server sends its thinking apart, so nothing in the text can be any. */
  isApart(): void {
    if (this.at === 'start') this.at = 'text';
    if (this.at === 'text') this.sofar = null;
  }
}

/** As much of a key at the end of a text is no coincidence any more. */
const SHORTEST_BEGINNING = 8;

/** An answer that ends in the middle of a key leaves the first part of it behind. */
function withoutBegunKey(key: string, text: string): string {
  // It can also end in the middle of a sign that is written as in HTML.
  for (const whole of [text, text.replace(/&#?\w{0,20}$/, '')]) {
    const { plain, from } = asRead(`${whole} `);
    const all = plain.slice(0, -1);
    for (const form of [key, encodeURIComponent(key), Buffer.from(key).toString('base64')]) {
      const begun = begunAtEnd(all.toLowerCase(), form.toLowerCase());
      if (begun >= SHORTEST_BEGINNING) return whole.slice(0, from(all.length - begun)) + TAKEN;
    }
  }
  return text;
}

/** So many signs can stand for one that is read. Nobody waits for more of them. */
const MOST_FOR_ONE = 16;

/**
 * Takes a key out of a text that comes in pieces. No form of a key has a space in it, so the last word is held back
 * until it is complete.
 */
class WithoutKey {
  private held = '';
  /** Of what is read. */
  private readonly longest: number;
  constructor(private readonly key: string | undefined) {
    // Written for an address, each sign can take three. The last one may not be complete.
    this.longest = (key?.length ?? 0) * 3 + MOST_FOR_ONE;
  }

  push(more: string, isEnd = false): string {
    if (!this.key) return more;
    this.held = scrubKey({ key: this.key }, this.held + more);
    const { plain, from } = asRead(this.held);
    let end = plain.length;
    const least = Math.max(0, end - this.longest);
    while (!isEnd && end > least && /\S/.test(plain[end - 1]!)) end -= 1;
    const cut = Math.max(from(end), this.held.length - this.longest * MOST_FOR_ONE);
    const text = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    return isEnd ? withoutBegunKey(this.key, text) : text;
  }
}

/**
 * Reads the answer of any server: lines of JSON as Ollama sends them, events (`data: …`) of everybody else, or one piece.
 * It takes the bytes as they come, cut anywhere. Throws a `BrokenAnswer` when nothing good can follow.
 */
export class AnswerReader {
  /** Everything so far, as the owner may see it. */
  text = '';
  thinking = '';
  /** Why the server stopped. Null: it did not say that the answer is complete. */
  ending: string | null = null;
  /** Nothing follows that matters. */
  isOver = false;
  counted: Counted = {};
  timing: Timing | null = null;

  private readonly parts: AnswerPart[] = [];
  private form: 'lines' | 'whole' | null = null;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private allBytes = 0;
  private readonly split = new ThinkingInText();
  private readonly clean: Record<AnswerPart['kind'], WithoutKey>;

  constructor(private readonly o: { key?: string; isJson?: boolean } = {}) {
    this.clean = { text: new WithoutKey(o.key), thinking: new WithoutKey(o.key) };
  }

  /** The new words, in the order in which they came. To be asked for also after an error. */
  take(): AnswerPart[] {
    return this.parts.splice(0);
  }

  push(bytes: Buffer): void {
    this.allBytes += bytes.length;
    if (this.allBytes > STREAM_LIMITS.streamBytes) throw new BrokenAnswer('too-long');
    let from = 0;
    for (let end = bytes.indexOf(10); end >= 0 && !this.isOver; end = bytes.indexOf(10, from)) {
      this.hold(bytes.subarray(from, end));
      from = end + 1;
      if (this.form !== 'whole') this.line(this.takeHeld());
      else this.hold(Buffer.from('\n'));
    }
    if (!this.isOver) this.hold(bytes.subarray(from));
  }

  /** The stream ended in good order. */
  end(): void {
    const rest = this.takeHeld();
    if (this.isOver) return;
    if (this.form === 'lines') this.line(rest);
    else this.whole(rest);
  }

  /** Nobody reads on: the words that were held back because they could have been the beginning of something else. */
  flush(): void {
    this.sort(this.split.push('', true));
    for (const kind of ['thinking', 'text'] as const) this.add(kind, this.clean[kind].push('', true));
  }

  private hold(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.pending.push(bytes);
    this.pendingBytes += bytes.length;
    const most = this.form === 'whole' || (this.form === null && this.o.isJson) ? STREAM_LIMITS.wholeBytes : STREAM_LIMITS.lineBytes;
    if (this.pendingBytes > most) throw new BrokenAnswer('too-long');
  }

  private takeHeld(): string {
    const text = Buffer.concat(this.pending).toString('utf8');
    this.pending = [];
    this.pendingBytes = 0;
    return text;
  }

  private line(raw: string): void {
    const line = raw.trim();
    // An empty line or one with a colon only says that the other side is still there.
    if (line === '' || line.startsWith(':')) return;
    const data = /^(?:data|error):\s*(.*)$/s.exec(line)?.[1];
    if (data === '[DONE]') {
      this.isOver = true;
      return;
    }
    const piece = parsed(data ?? line);
    if (isObject(piece)) {
      this.form = 'lines';
      return this.piece(line.startsWith('error:') && !piece.error ? { error: piece } : piece);
    }
    if (data === undefined && this.form === null && !/^(?:event|id|retry):/.test(line)) {
      // JSON over several lines, or a page of something else.
      this.form = 'whole';
      this.hold(Buffer.from(`${raw}\n`));
      return;
    }
    // Half a piece would leave a hole in the answer that nobody sees.
    if ((data ?? line).startsWith('{')) throw new BrokenAnswer('broke-off');
  }

  private whole(text: string): void {
    if (text.trim() === '') return;
    const piece = parsed(text.trim());
    if (!isObject(piece)) {
      if (this.form === null) return this.line(text);
      throw new BrokenAnswer('broke-off');
    }
    return this.piece(piece);
  }

  private piece(piece: Json): void {
    const choice = objectOf(Array.isArray(piece.choices) ? piece.choices[0] : undefined);
    const wrong = errorIn(piece) ?? errorIn(choice);
    if (wrong !== null) throw new BrokenAnswer('error', wrong);
    // In the words of several services. None of them says that the answer is complete.
    if (/error|abort|cancel|interrupt|insufficient/i.test(textOf(choice.finish_reason))) throw new BrokenAnswer('error');
    if (piece.remote_host || piece.remote_model) throw new BrokenAnswer('passes-on');

    const said = objectOf(piece.message ?? choice.delta ?? choice.message);
    const words = wordsIn(said.content);
    const thinking = [said.thinking, said.reasoning_content, said.reasoning].map(textOf).find(Boolean) ?? words.thinking;
    if (thinking) {
      this.split.isApart();
      this.add('thinking', this.clean.thinking.push(thinking.replace(STEERS, '')));
    }
    if (words.text) this.sort(this.split.push(words.text.replace(STEERS, '')));

    const counted = countedIn(piece, choice);
    Object.assign(this.counted, counted);
    this.timing = timingIn(piece, counted) ?? this.timing;
    const wasOver = this.ending !== null;
    const ending = piece.done === true ? textOf(piece.done_reason) || 'stop' : textOf(choice.finish_reason);
    if (ending) this.ending = USUAL_ENDINGS.get(ending) ?? ending;
    // The way of everybody else counts in a piece behind the end.
    this.isOver = piece.done === true || (wasOver && counted.input !== undefined);
  }

  private sort(parts: ReturnType<ThinkingInText['push']>): void {
    for (const { kind, text, isBefore } of parts) {
      if (!isBefore) {
        this.add(kind, this.clean[kind].push(text));
        continue;
      }
      const held = this.clean.text.push(text, true);
      this.thinking += this.text;
      this.text = '';
      this.add('thinking', held);
    }
  }

  private add(kind: AnswerPart['kind'], text: string): void {
    if (text === '') return;
    this[kind] += text;
    this.parts.push({ kind, text });
    if (this.text.length + this.thinking.length > STREAM_LIMITS.chars) throw new BrokenAnswer('too-long');
  }
}
