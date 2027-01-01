import type { Words } from '../lib/projects.js';

/** Commands stand between backticks. A single one is a sign like any other, for example in a title. */
export function WithCode({ text }: { text: string }) {
  return text.split(/`([^`]+)`/).map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

/** A sentence with names in it that somebody else gave. Whatever stands in them, they are only shown. */
export function Said({ words }: { words: Words }) {
  return words.map((part, i) =>
    typeof part === 'string' ? (
      part
    ) : (
      <code key={i}>
        <bdi dir="ltr">{part.code}</bdi>
      </code>
    ),
  );
}
