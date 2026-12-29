const MAX_CHARS = 60;

/** Marks that turn the direction of the text after them around, also of the words of the app. */
export const TURN_MARKS = /[\u202a-\u202e\u2066-\u2069]/g;

/** A name that somebody else gave a file, without what leaves its line or turns the text after it around. */
export const plainFileName = (name: string): string =>
  name.replace(/[/\\\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '_');

/** The title of a conversation as a file name that every system accepts, in any language. */
export function exportFileName(title: string): string {
  const name = title
    .replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069/\\:*?"<>|]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '');
  const short = [...name].slice(0, MAX_CHARS).join('').replace(/[.\s]+$/, '');
  return `${short || 'Conversation'}.md`;
}
