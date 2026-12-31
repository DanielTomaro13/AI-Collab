import { MEMORY_LIMITS, comparable, tidyLine } from '../../shared/memory.js';
import { scanForSecrets } from '../hooks/secret-guard.js';

/** Fewer characters say nothing that is worth keeping. */
const LEAST_CHARS = 8;
const LEAST_WORDS = 2;

/** Why a sentence is not suggested. The log gets this and never the words. */
export type NotAccepted =
  | 'question_too_long'
  | 'no_sentence'
  | 'not_in_the_question'
  | 'secret'
  | 'private'
  | 'hidden_signs';

export type Accepted = { text: string; why?: undefined } | { text?: undefined; why: NotAccepted };

/** Signs that nobody sees and a model still reads. Those that join letters or say in which direction they run may stay. */
const UNSEEN = /[\u00ad\u061c\u180e\u200b\u2060-\u206f\u202a-\u202e\ufeff\u{e0000}-\u{e01ef}]/gu;

/** What the owner reads is all that their AIs read. */
export const withoutUnseen = (text: string): string => text.replace(UNSEEN, '');

/**
 * What an AI pointed at becomes a suggestion only when it is a whole sentence that the owner typed in this very question.
 * The AI chooses a sentence and nothing else: what is kept is what the owner wrote. So neither a web page nor a file, a
 * connection or an AI can get a word of its own in, and none can cut a sentence so that it says something else.
 */
export function acceptWords(words: string, question: string): Accepted {
  if (question.length > MEMORY_LIMITS.question) return { why: 'question_too_long' };
  if (!isSentence(tidyLine(words))) return { why: 'no_sentence' };
  const found = ownSentences(question).find(({ start, end }) => bare(question.slice(start, end)) === bare(words));
  if (!found) return { why: 'not_in_the_question' };

  const text = tidyLine(question.slice(found.start, found.end));
  if (!isSentence(text)) return { why: 'no_sentence' };
  const isInSecret = scanForSecrets(question).matches.some(({ start, end }) => start < found.end && end > found.start);
  if (isInSecret || scanForSecrets(text).hasSecrets) return { why: 'secret' };
  if (withoutUnseen(text) !== text) return { why: 'hidden_signs' };
  if (isPrivate(text)) return { why: 'private' };
  return { text };
}

const isSentence = (text: string): boolean =>
  text.length >= LEAST_CHARS && text.length <= MEMORY_LIMITS.line && countWords(text) >= LEAST_WORDS;

/** Also of a language that puts no blanks between its words. */
const countWords = (text: string): number =>
  [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)].filter(({ isWordLike }) => isWordLike).length;

// --- What the owner wrote, sentence by sentence ----------------------------------------------------

interface Span {
  start: number;
  end: number;
}

const ENDS = '.!?…؟۔।॥。！？｡';
/** Those after which no blank is needed. */
const ENDS_TIGHT = /[。！？｡]$/;
const QUOTES = '"“”„‟«»「」『』';

/** By this the same sentence is known again, also without the signs around it, which are easily left out or added. */
export const bare = (sentence: string): string =>
  comparable(sentence).replace(new RegExp(`^["'\\s]+|["'\\s${ENDS}]+$`, 'gu'), '');

/** `- `, `2) `, `## `, `- [ ] `. Not `2. `, which begins a day in some languages. */
const LIST_SIGN = /^\s*(?:(?:[-*+•–]|#{1,6}|\d{1,3}\))\s+(?:\[[ xX]\]\s+)?)?/;
const IS_ITEM = /^\s*(?:[-*+•–]|\d{1,3}[.)])\s/;
const FENCE = /^ {0,3}(```|~~~)/;
/** Code that is moved in, and the words of somebody else. */
const NOT_OWN = /^(?: {4}|\t)|^\s*>/;

interface Block extends Span {
  /** Says something only together with what stands above: an item below "Please do not", a line below a colon. */
  isLed: boolean;
}

/** All whole sentences that stand for themselves, and in none of what the owner only passes on: code and quotations. */
export function ownSentences(text: string): Span[] {
  let quotes = 0;
  return blocksOf(text).flatMap((block) =>
    sentencesIn(text, block).filter(({ start, end }) => {
      const sentence = text.slice(start, end);
      const isInside = quotes % 2 === 1;
      quotes += countQuotes(sentence);
      return !block.isLed && !isInside && quotes % 2 === 0 && !isAllQuoted(sentence);
    }),
  );
}

const countQuotes = (text: string): number => [...text].filter((sign) => QUOTES.includes(sign)).length;
const isAllQuoted = (sentence: string): boolean =>
  countQuotes(sentence) === 2 && new RegExp(`^[${QUOTES}].*[${QUOTES}][${ENDS}]*$`, 'su').test(sentence);

/**
 * Lines that belong together. A new line ends a sentence, except where the next one plainly goes on with it: in small
 * letters, after a line without an end.
 */
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let open: Block | undefined;
  let fence: string | undefined;
  /** The last one that is no item of a list. */
  let above: Block | undefined;
  for (const { 0: line, index } of text.matchAll(/[^\n]*(?:\n|$)/g)) {
    const mark = FENCE.exec(line)?.[1];
    if (fence || mark || line.trim() === '' || NOT_OWN.test(line)) {
      if (mark) fence = fence === mark ? undefined : (fence ?? mark);
      open = undefined;
      continue;
    }
    const isItem = IS_ITEM.test(line);
    const end = index + line.length;
    const wordsOf = (block: Block | undefined) => text.slice(block?.start ?? 0, block?.end ?? 0);
    if (open && !isItem && startsSmall(line) && !hasEnd(wordsOf(open))) {
      open.end = end;
      continue;
    }
    const isLed = isItem ? above !== undefined && !hasEnd(wordsOf(above)) : /[:：]\s*$/.test(wordsOf(above));
    blocks.push((open = { start: index + LIST_SIGN.exec(line)![0].length, end, isLed }));
    if (!isItem) above = open;
  }
  return blocks;
}

const startsSmall = (text: string): boolean => /^[^\p{L}\p{N}]*\p{Ll}/u.test(text);
/** Three dots end nothing: "please do not ... use euros". */
const isOpenEnd = (ends: string): boolean => /…|\.\./.test(ends);
function hasEnd(text: string): boolean {
  const ends = new RegExp(`([${ENDS}]+)[^\\p{L}\\p{N}]*$`, 'u').exec(text)?.[1];
  return ends !== undefined && !isOpenEnd(ends);
}

/** Cuts only where a sentence surely ends. Where that is not clear, two stay one, and then nothing is suggested. */
function sentencesIn(text: string, { start, end }: Span): Span[] {
  const block = text.slice(start, end);
  const cuts = [...block.matchAll(new RegExp(`([${ENDS}]+)(["'”’“»«›‹)\\]」』]*)`, 'gu'))]
    .filter((match) => isSureEnd(block, match))
    .map((match) => match.index + match[0].length);
  return [0, ...cuts].flatMap((from, i) => {
    const piece = block.slice(from, cuts[i] ?? block.length);
    const words = piece.trim();
    if (words === '') return [];
    const at = start + from + piece.indexOf(words);
    return [{ start: at, end: at + words.length }];
  });
}

/** Ends with a full stop and goes on, in the languages that are common here. */
const SHORT_FORMS = new Set(
  ('abb abbr abs abt approx apt art asst aug av ave bros bspw bzgl bzw ca capt cf co corp dec dept dipl dr ed eds eg egtl ' +
    'eigtl engl entspr est etc evtl excl exkl feb fig figs fr ggf govt hr hrsg ie inc incl ing inkl insb insbes jan jr jul ' +
    'jun kap lt ltd max med mgmt min mio misc mr mrd mrs ms mt nov nr nrs num oct okt op ord par pl pp pres prof pág ref ' +
    'resp rev sen sep sept sgt sig sog sr sra st std str tel tsd ua univ usf usw verl vgl vol vols vs zb zit zzgl zzt').split(' '),
);
/** Hardly any other short form is as long, so the next sentence may begin in small letters. */
const LONG_WORD = 4;

function isSureEnd(block: string, { index, 0: whole, 1: ends = '', 2: closing = '' }: RegExpExecArray): boolean {
  const rest = block.slice(index + whole.length);
  if (rest.trim() === '') return true;
  if (isOpenEnd(ends)) return false;
  if (!/^\s/.test(rest) && !(closing === '' && ENDS_TIGHT.test(ends))) return false;
  const goesOnSmall = startsSmall(rest);
  if (ends !== '.') return !goesOnSmall;
  const before = block.slice(0, index);
  // "No. 5" and "Use euros . 5 lines" look alike.
  if (/\s$/.test(before) || /^\s*\p{N}/u.test(rest)) return false;
  const word = /[\p{L}\p{M}\p{N}.]*$/u.exec(before)![0];
  const isShortForm = word.includes('.') || /^(?:\p{L}|\p{N}+)$/u.test(word) || SHORT_FORMS.has(word.toLowerCase());
  return !isShortForm && (!goesOnSmall || (closing === '' && word.length >= LONG_WORD));
}

// --- What is never suggested -----------------------------------------------------------------------

const MAIL = /[^\s@]@[^\s@]/;
const WEB_ADDRESS = /:\/\/|[\p{L}\p{N}]\.\p{L}{2,}/u;
/** Telephone numbers, cards, accounts and dates, however they are grouped. */
const LONG_NUMBER = /\p{Nd}(?:[\s\p{Pd}./()]*\p{Nd}){5}/u;
/** What people call that which nobody else may know, in the languages that are common here. */
const SECRET_WORD = new RegExp(
  [
    // As a word of its own, because they stand in others.
    String.raw`(?<![\p{L}\p{N}])(?:pins?|puks?|iban|bic|cv[cv]|claves?|senhas?|hasł\p{L}*|hesl\p{L}*|şifre\p{L}*|api[\s-]?keys?)(?![\p{L}\p{N}])`,
    String.raw`pass[\s-]?(?:word|code|phrase|w[oö]rt)|kennw[oö]rt|geheim(?:zahl|nummer)|zugangsdaten|pin[\s-]?code|(?:secret|access|private)[\s-]key`,
    String.raw`(?:security|recovery|login)[\s-]code|social security|credentials|mots? de passe|code secret|contraseña|palavra-passe|wachtwoord`,
    String.raw`lösenord|passord|adgangskode|salasana|парол|κωδικ|סיסמ|كلمة (?:السر|المرور)|पासवर्ड|パスワード|暗証番号|密[码碼]|비밀번호`,
  ].join('|'),
  'iu',
);

/** An address, a long number or something about a password. Whose data a sentence holds, nobody can tell here. */
function isPrivate(text: string): boolean {
  const plain = text.normalize('NFKC');
  return [MAIL, WEB_ADDRESS, LONG_NUMBER, SECRET_WORD].some((form) => form.test(plain));
}
