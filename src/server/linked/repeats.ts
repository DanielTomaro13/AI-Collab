/** A small model can fall into a circle and then writes the same words until its room is used up. */

/** Fewer signs than this can be a refrain, a table or a drawing that is only cut. */
const LEAST_CHARS = 1_500;
const LEAST_TIMES = 4;
/** Longer circles than a third of this are not looked for. */
const WINDOW = 60_000;

const wordsOf = (text: string): string[] =>
  text.toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}]+/gu) ?? [];
/** Nobody asks for something longer again and again. */
const LONGEST_ASKED = 100;

/** Whether the question has these words in it, as in "Write it a hundred times". `three` are three rounds of them. */
function isAskedFor(three: string, prompt: string): boolean {
  const words = wordsOf(three);
  const count = words.length - wordsOf(three.slice(0, (three.length / 3) * 2)).length;
  if (count > LONGEST_ASKED) return false;
  const asked = ` ${wordsOf(prompt).join(' ')} `;
  // A round begins anywhere, so the first word can be half of one.
  return words.slice(1, count + 1).some((_, from) => asked.includes(` ${words.slice(1 + from, 1 + from + count).join(' ')} `));
}

/** Numbers, lines and rows can be equal and still be meant. An empty round is never meant. */
const canBeMeant = (round: string): boolean => /\S/.test(round) && !/\p{L}/u.test(round);
const isTable = (lines: string): boolean => {
  const rows = lines.split('\n').slice(1, -1);
  return rows.length > 0 && rows.every((row) => /^\s*\|/.test(row));
};

/**
 * The text up to the end of the first round of the circle in which it ends, and of the sentence or line there. Null: it
 * does not end in a circle, or in one that somebody can want. The last round can be cut anywhere.
 */
export function withoutCircle(text: string, prompt: string): string | null {
  const from = Math.max(0, text.length - WINDOW);
  const length = text.length - from;
  const last = text.length - 1;
  // For each number of signs at the end: how many of them are there a second time, further on in the same piece.
  const same = new Int32Array(length + 1);
  let most = 0;
  let round = 0;
  for (let signs = 2, known = 0; signs <= length; signs += 1) {
    while (known > 0 && text[last - known] !== text[last - signs + 1]) known = same[known]!;
    if (text[last - known] === text[last - signs + 1]) known += 1;
    same[signs] = known;
    const size = signs - known;
    if (signs >= LEAST_CHARS && signs >= size * LEAST_TIMES) [most, round] = [signs, size];
  }
  if (most === 0) return null;
  let start = text.length - most;
  while (start > 0 && text[start - 1] === text[start - 1 + round]) start -= 1;
  if (canBeMeant(text.slice(start, start + round)) || isTable(text.slice(start)) || isAskedFor(text.slice(start, start + 3 * round), prompt)) return null;
  const behind = text.slice(start + round, start + 2 * round);
  return `${text.slice(0, start + round)}${/^.*?(?:[.!?](?=\s)|$)/m.exec(behind)![0]}`.trimEnd();
}

/**
 * The marks around the texts of a question, such as `<work_plan nonce="…">`. A small model can write them into its answer.
 * Each question has a word of its own in them, so nothing that somebody means to say looks like one.
 */
export function withoutMarks(answer: string, prompt: string): string {
  const marks = [...answer.matchAll(/<([a-z_]{1,40})(?: [^<>\n]{0,200})? nonce="[\w-]{1,80}"[^<>\n]{0,1000}>/g)].filter(([mark]) => prompt.includes(mark));
  if (marks.length === 0) return answer;
  return marks.reduce((left, [mark, name]) => left.replaceAll(mark, '').replaceAll(`</${name}>`, ''), answer).trim();
}
