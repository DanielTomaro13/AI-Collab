import { showHidden } from '../changes/lines.js';
import type { JsonObject } from './types.js';

/**
 * The values of a step as the owner reads them before a yes, on every screen the same: whole, in the order in which they
 * go out, and with a mark for each character that nobody can see. They come from the text that is hashed and sent.
 */
export function shownArgs(argsJson: string): [name: string, value: string][] {
  return Object.entries(JSON.parse(argsJson) as JsonObject).map(([name, value]) => [
    showHidden(name),
    showHidden(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
  ]);
}
