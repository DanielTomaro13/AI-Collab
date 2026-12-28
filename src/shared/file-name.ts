const MAX_CHARS = 60;

/** The title of a conversation as a file name that every system accepts, in any language. */
export function exportFileName(title: string): string {
  const name = title
    .replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069/\\:*?"<>|]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '');
  const short = [...name].slice(0, MAX_CHARS).join('').replace(/[.\s]+$/, '');
  return `${short || 'Conversation'}.md`;
}
