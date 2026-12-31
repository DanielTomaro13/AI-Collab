/**
 * Characters that cannot be seen, that look like a normal space, or that turn a line around.
 * Tabs, line breaks and the normal space are not among them; a carriage return is when it stands alone.
 */
export const HIDDEN =
  /(?![\t\n ]|\r\n)[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u2800]/u;
const HIDDEN_ALL = new RegExp(HIDDEN, 'gu');

export const hasHidden = (text: string): boolean => HIDDEN.test(text);

const writtenOut = (char: string): string =>
  `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`;

/** With a mark such as `[U+202E]` in the place of each of these characters. */
export const showHidden = (text: string): string => text.replace(HIDDEN_ALL, writtenOut);
