/** A small model can fall into a circle and then writes the same words until its room is used up. */

/** Fewer signs than this can be a table or a drawing that is only cut. */
const LEAST_CHARS = 400;
const LEAST_TIMES = 4;
/** Longer circles than a third of this are not looked for. */
const WINDOW = 60_000;

/**
 * The text up to the end of the first round of the circle in which it ends, and of the sentence or line there. Null: it
 * does not end in a circle. The last round can be cut anywhere.
 */
export function withoutCircle(text: string): string | null {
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
  const behind = text.slice(start + round, start + 2 * round);
  return `${text.slice(0, start + round)}${/^.*?(?:[.!?](?=\s)|$)/m.exec(behind)![0]}`.trimEnd();
}

/**
 * The marks around the texts of a question, such as `<work_plan nonce="…">`. A small model can write them into its answer.
 * Each question has a word of its own in them, so nothing that somebody means to say looks like one.
 */
export function withoutMarks(answer: string, prompt: string): string {
  const marks = [...answer.matchAll(/<([a-z_]+)[^<>\n]* nonce="[\w-]+"[^<>\n]*>/g)].filter(([mark]) => prompt.includes(mark));
  if (marks.length === 0) return answer;
  return marks.reduce((left, [mark, name]) => left.replaceAll(mark, '').replaceAll(`</${name}>`, ''), answer).trim();
}
