/** The lines that say something, without what only sets them apart. */
const linesOf = (text: string) =>
  text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

/**
 * Whether the Room Brief already has a text, line by line and in one piece. Blank lines and
 * indentation do not count. The page asks before it offers to add the text, the server before it does.
 */
export function briefHas(briefMd: string, text: string): boolean {
  const lines = linesOf(text);
  return lines.length > 0 && `\n${linesOf(briefMd).join('\n')}\n`.includes(`\n${lines.join('\n')}\n`);
}
