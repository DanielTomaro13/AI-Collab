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

/** Signs that join letters, say in which direction they run, or choose how a sign looks. */
const JOINERS = '\\u200c-\\u200f\\ufe00-\\ufe0f';
/** What nobody sees and a model still reads. Joiners may stay, but in a longer row they can spell out words. */
const UNSEEN = new RegExp(
  `(?![\\t-\\r${JOINERS}])[\\p{Default_Ignorable_Code_Point}\\p{Cc}\\ufff9-\\ufffb]|(?<=[${JOINERS}]{2})[${JOINERS}]+`,
  'gu',
);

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
  const own = ownSentences(question);
  const same = (read: (sentence: string) => string) => own.find(({ start, end }) => read(question.slice(start, end)) === read(words));
  const found = same(bare) ?? same(withoutCall);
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
  comparable(sentence).replace(new RegExp(`^["'¡¿\\s]+|["'\\s${ENDS}]+$`, 'gu'), '');

/** The same without "@grok" in front. That only says who is asked, so an AI may leave it out. */
const withoutCall = (sentence: string): string =>
  bare(sentence).replace(/^(?:@[\p{L}\p{N}-]+(?!['\p{L}\p{N}])[\s,:]*(?:(?:and|&)\s+(?=@))?)+/u, '');

/** `- `, `2) `, `## `, `- [ ] `. Not `2. `, which begins a day in some languages. */
const LIST_SIGN = /^\s*(?:(?:[-*+•–]|#{1,6}|\d{1,3}\))\s+(?:\[[ xX]\]\s+)?)?/;
const IS_ITEM = /^\s*(?:[-*+•–]|\d{1,3}[.)])\s/;
const HEADING = /^\s*(?:#{1,6}\s|(\*\*|__)[^\n]*\1\s*$)/;
/** Also with signs behind it. A smiley is none. */
const COLON_AT_END = /[:：](?!-?[()])[^\p{L}\p{N}]*$/u;
const FENCE = /^ {0,3}(```|~~~)/;
/** Code that is moved in, and the words of somebody else. */
const NOT_OWN = /^(?: {4}|\t)|^\s*>/;

interface Block extends Span {
  /** Says something only together with what stands above: an item below "Please do not", a line below a colon. */
  isLed: boolean;
}

/** All whole sentences that stand for themselves, and in none of what the owner only passes on: code and quotations. */
export function ownSentences(text: string): Span[] {
  const blocks = blocksOf(text);
  const setApart = setApartIn(blocks.reduce((own, { start, end }) => own.padEnd(start) + text.slice(start, end), ''));
  let quotes = 0;
  return blocks.flatMap((block) =>
    sentencesIn(text, block).filter(({ start, end }) => {
      const sentence = text.slice(start, end);
      const isInside = quotes % 2 === 1;
      quotes += countQuotes(sentence);
      if (block.isLed || isInside || quotes % 2 === 1 || isAllQuoted(sentence)) return false;
      const last = start + sentence.replace(new RegExp(`[${ENDS}]+$`), '').length;
      return !setApart.some((part) =>
        part.start === start ? part.end >= last : part.start < end && part.end > start && (part.start < start || part.end > end),
      );
    }),
  );
}

/** Between single quotation marks, in brackets, between tags, or as code within a line. No apostrophe and no smiley begins one. */
const SET_APART =
  /(?<![\p{L}\p{N}])['‘‚‹´](?=[^\s\d])[^]*?\S['’‘›´](?![\p{L}\p{N}])|(?<![:;=8][-']?)[([{（【][^]*?[)\]}）】]|<([a-z][\w-]*)[^<>]*>[^]*?<\/\1>|`[^`\n]+`/giu;
const setApartIn = (own: string): Span[] =>
  [...own.matchAll(SET_APART)].map(({ 0: part, index }) => ({ start: index, end: index + part.length }));

/** In Hebrew one of them stands in short forms. */
const countQuotes = (text: string): number =>
  [...text.replace(/(?<=\p{Script=Hebrew})"(?=\p{Script=Hebrew})/gu, '')].filter((sign) => QUOTES.includes(sign)).length;
const isAllQuoted = (sentence: string): boolean =>
  countQuotes(sentence) === 2 && new RegExp(`^[${QUOTES}].*[${QUOTES}][${ENDS}]*$`, 'su').test(sentence);

/**
 * Lines that belong together. A new line ends a sentence, except where the next one plainly goes on with it: in small
 * letters, after a line without an end.
 */
function blocksOf(text: string): Block[] {
  const blocks: (Block & { isItem: boolean; isHeading: boolean })[] = [];
  let open: Block | undefined;
  let fence: string | undefined;
  /** The last one that is no item of a list. */
  let above: Block | undefined;
  let between: 'nothing' | 'blank' | 'not own' = 'nothing';
  /** A line further up announces what comes. Once something stands right below it, that goes on up to the next blank line. */
  let announced: 'to come' | 'going on' | undefined;
  const wordsOf = ({ start, end }: Block) => text.slice(start, end);
  const announces = (last: (typeof blocks)[number] | undefined): boolean =>
    last !== undefined && (COLON_AT_END.test(wordsOf(last)) || (last.isHeading && !hasEnd(wordsOf(last))));
  for (const { 0: line, index } of text.matchAll(/[^\n]*(?:\n|$)/g)) {
    const mark = FENCE.exec(line)?.[1];
    if (fence || mark || line.trim() === '' || NOT_OWN.test(line)) {
      if (mark) fence = fence === mark ? undefined : (fence ?? mark);
      if (line.trim() !== '') between = 'not own';
      else if (between === 'nothing') between = 'blank';
      open = undefined;
      continue;
    }
    const isItem = IS_ITEM.test(line);
    const end = index + line.length;
    const last = blocks.at(-1);
    if (open && !isItem && startsSmall(line) && !hasEnd(wordsOf(open))) {
      // The first of what comes, in small letters. More of it can stand below.
      if (announces(last)) announced = 'going on';
      open.end = end;
      continue;
    }
    if (announces(last)) announced = 'to come';
    if (between === 'not own' || (between === 'blank' && announced === 'going on')) announced = undefined;
    let isLed = announced !== undefined;
    if (isItem && last?.isItem) isLed = last.isLed || announces(last);
    else if (isItem) isLed ||= above !== undefined && (between === 'nothing' || !hasEnd(wordsOf(above)));
    if (announced && (isItem || between === 'nothing')) announced = 'going on';

    const block = { start: index + LIST_SIGN.exec(line)![0].length, end, isLed, isItem, isHeading: HEADING.test(line) };
    blocks.push(block);
    open = block;
    if (!isItem) above = block;
    between = 'nothing';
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
  ('abb abbr abs abt approx apt art asst aug av avda ave avv bijv bros bspw bzgl bzw ca capt cf co col corp dec dept dhr dipl ' +
    'dott dr dra ed eds eg egtl eigtl engl entspr est etc evtl excl exkl feb fig figs fr gem gen ggf gov govt hon hr hrsg ie ' +
    'inc incl ing inkl insb insbes inż jan jr jul jun kap lfd lt ltd max med mevr mgmt min mio misc mr mrd mrs ms mt mx nov np ' +
    'nr nrs num oct okt op ord par pl pp pres prof pág ref rep resp rev sen sep sept sgt sig sog sr sra srta st std stk str tel ' +
    'tsd ua ud uds ul univ usf usw verl vgl vol vols vs zb zit zzgl zzt').split(' '),
);
/** "don't" and the like: what stands behind the sign is no word of its own. */
const JOINED = /\p{L}['’][dmst]$|\p{Script=Hebrew}"\p{Script=Hebrew}$/u;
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
  const isAlone = /^(?:\p{L}|\p{N}+)$/u.test(word) && !JOINED.test(before);
  const isShortForm = word.includes('.') || isAlone || SHORT_FORMS.has(word.toLowerCase());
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
    String.raw`(?<![\p{L}\p{N}])(?:pins?|puks?|iban|bic|cv[cv]|claves?|senhas?|hasł\p{L}*|hesl\p{L}*|şifre\p{L}*|parolă|api[\s-]?keys?)(?![\p{L}\p{N}])`,
    String.raw`pass[\s-]?(?:word|code|phrase|w[oö]rt)|kennw[oö]rt|geheim(?:zahl|nummer)|zugangsdaten|pin[\s-]?code|(?:secret|access|private)[\s-]key`,
    String.raw`(?:security|recovery|login|access|door|gate|alarm)[\s-]?codes?|code for the (?:door|gate|alarm)|(?:zugangs|tür|alarm)code|social security|credentials|mots? de passe|code secret|contraseña|palavra-passe|wachtwoord`,
    String.raw`lösenord|passord|adgangskode|salasana|парол|κωδικ|סיסמ|كلمة (?:السر|المرور)|पासवर्ड|パスワード|暗証番号|密[码碼]|비밀번호|口令`,
    String.raw`jelsz[oó]|lozink|zapork|mật khẩu|kata sandi|รหัสผ่าน|رمز عبور|گذرواژه`,
  ].join('|'),
  'iu',
);

/** An address, a long number or something about a password. Whose data a sentence holds, nobody can tell here. */
function isPrivate(text: string): boolean {
  const plain = text.normalize('NFKC');
  return [MAIL, WEB_ADDRESS, LONG_NUMBER, SECRET_WORD].some((form) => form.test(plain));
}
