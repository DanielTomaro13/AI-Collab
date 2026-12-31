import { showHidden } from '../changes/lines.js';

/** What somebody else has written, as one line and with every sign to be seen. */
export function shortened(text: string, chars: number): string {
  const line = [...showHidden(text).replace(/\s+/g, ' ').trim()];
  return line.length <= chars ? line.join('') : `${line.slice(0, chars - 1).join('')}…`;
}
