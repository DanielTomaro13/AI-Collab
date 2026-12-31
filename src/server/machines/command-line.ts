/**
 * Takes a line for bash apart into its single commands, as far as that is needed to say what the number means with which it ended.
 * It runs nothing and knows no variables. What it cannot read for certain is never `isChain`.
 */

export interface SingleCommand {
  /** Without quotes, and without where its output goes. None: it was nothing but that. */
  words: string[];
  /** Where it begins in the line. */
  at: number;
}

export interface CommandLine {
  commands: SingleCommand[];
  /** Joined by nothing but `&&`: it ended well only if each of them did. */
  isChain: boolean;
  /** False: something is open at its end, so there may be more in it than was found. */
  isWhole: boolean;
}

/** Something in brackets, and what stood before it. */
interface Outside {
  end: ')' | '`';
  words: string[];
  word: string | null;
  at: number;
  isInQuotes: boolean;
}

/** Where output goes and input comes from. The text of `<<` stands in the lines below. */
const DIRECTION = /^(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/;

export function readCommandLine(text: string): CommandLine {
  const commands: SingleCommand[] = [];
  const outside: Outside[] = [];
  const textsBelow: { end: string; isIndented: boolean }[] = [];
  let isChain = true;
  let isWhole = true;
  let words: string[] = [];
  let word: string | null = null;
  let at = 0;
  let isInQuotes = false;
  /** The next word is a file or the end of a text below, and none of the command. */
  let direction: string | null = null;
  /** `&&` came last, so that a new line does not end anything. */
  let goesOn = false;
  /** `;` or a new line came. It counts only when something follows. */
  let isNext = false;
  /** `> file` alone is a command as well, but behind brackets it belongs to them. */
  let isDirected = false;
  let isBehindBrackets = false;

  const add = (sign: string, i: number): void => {
    if (word === null && words.length === 0) at = i;
    word = (word ?? '') + sign;
  };
  const endWord = (): void => {
    if (word === null) return;
    if (direction === null) words.push(word);
    else if (direction === '<<' || direction === '<<-') textsBelow.push({ end: word, isIndented: direction === '<<-' });
    direction = null;
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    const isCommand = words.length > 0 || (isDirected && !isBehindBrackets);
    isDirected = isBehindBrackets = false;
    if (!isCommand) return;
    if (isNext) isChain = false;
    commands.push({ words, at });
    words = [];
    goesOn = false;
  };
  const goIn = (end: Outside['end']): void => {
    outside.push({ end, words, word, at, isInQuotes });
    [words, word, isInQuotes] = [[], null, false];
  };
  const comeOut = (): void => {
    endCommand();
    ({ words, word, at, isInQuotes } = outside.pop()!);
    isBehindBrackets = word === null && words.length === 0;
  };
  const direct = (sign: string, i: number): void => {
    direction = sign;
    isDirected = true;
    if (words.length === 0) at = i;
  };

  for (let i = 0; i < text.length; i += 1) {
    const sign = text[i]!;
    const next = text[i + 1];
    if (sign === '\\') {
      if (next !== undefined && next !== '\n') add(next, i);
      i += 1;
    } else if (sign === '$' && next === '(') {
      // What it says becomes a part of another command, and how it ends is lost.
      isChain = false;
      add('', i);
      goIn(')');
      i += 1;
    } else if (sign === '`') {
      isChain = false;
      if (outside.at(-1)?.end === '`') comeOut();
      else {
        add('', i);
        goIn('`');
      }
    } else if (sign === '"') {
      isInQuotes = !isInQuotes;
      add('', i);
    } else if (isInQuotes) add(sign, i);
    else if (sign === "'") {
      const end = text.indexOf("'", i + 1);
      // After a `$` other signs count in such quotes.
      if (end < 0 || text[i - 1] === '$') isChain = false;
      if (end < 0) isWhole = false;
      add(text.slice(i + 1, end < 0 ? undefined : end), i);
      i = end < 0 ? text.length : end;
    } else if (sign === '#' && word === null) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end - 1;
    } else if (sign === '\n') {
      endCommand();
      if (!goesOn && commands.length > 0) isNext = true;
      for (const { end, isIndented } of textsBelow.splice(0)) {
        for (let isOver = false; !isOver; ) {
          if (i >= text.length) {
            isChain = isWhole = false;
            break;
          }
          const lineEnd = text.indexOf('\n', i + 1);
          const line = text.slice(i + 1, lineEnd < 0 ? undefined : lineEnd);
          isOver = (isIndented ? line.replace(/^\t+/, '') : line) === end;
          i = lineEnd < 0 ? text.length : lineEnd;
        }
      }
    } else if (sign === ' ' || sign === '\t' || sign === '\r') endWord();
    else if (sign === ';') {
      endCommand();
      isNext = true;
    } else if (sign === '&' && next === '>') {
      endWord();
      direct('>', i);
      i += text[i + 2] === '>' ? 2 : 1;
    } else if (sign === '&' && next === '&') {
      endCommand();
      goesOn = true;
      i += 1;
    } else if (sign === '&' || sign === '|') {
      endCommand();
      isChain = false;
      if (sign === '|' && (next === '|' || next === '&')) i += 1;
    } else if (sign === '<' || sign === '>') {
      // A number right before it says which output is meant.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      const [found] = DIRECTION.exec(text.slice(i, i + 3))!;
      i += found.length - 1;
      if (text[i + 1] === '(') {
        isChain = false;
        goIn(')');
        i += 1;
      } else direct(found, i);
    } else if (sign === '(') {
      // Before a command it only holds some together. After a word it makes a new command of that name.
      if (word !== null || words.length > 0) isChain = false;
      goIn(')');
    } else if (sign === ')') {
      if (outside.at(-1)?.end === ')') comeOut();
      else {
        endCommand();
        isChain = false;
      }
    } else add(sign, i);
  }
  const isOpen = isInQuotes || outside.length > 0;
  while (outside.length > 0) comeOut();
  endCommand();
  if (isOpen || textsBelow.length > 0) isChain = isWhole = false;
  return { commands, isChain, isWhole };
}
