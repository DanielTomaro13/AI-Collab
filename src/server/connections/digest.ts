import { createHash } from 'node:crypto';
import type { RunCeiling } from '../../shared/access.js';
import type { ConnectionTool, JsonObject, RawTool } from './types.js';

/** What is nested deeper breaks whoever walks through it. */
const MAX_LEVELS = 100;

/** One text for equal values, whatever the order of their names. It is built as text, so that no name can get lost. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'null';
  const entries = Object.entries(value).filter(([, inner]) => inner !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([name, inner]) => `${JSON.stringify(name)}:${canonicalJson(inner)}`).join(',')}}`;
}

const digestOf = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Changes with everything that a service says about a tool. */
export const toolDigest = (tool: RawTool): string =>
  digestOf([tool.name, tool.title, tool.description, tool.inputSchema, tool.annotations]);

/** What a yes is for: this connection, this tool as it was approved, and exactly these values. */
export const callDigest = (connectionId: string, tool: Pick<ConnectionTool, 'name' | 'digest'>, args: JsonObject): string =>
  digestOf([connectionId, tool.name, tool.digest, args]);

/** What a yes to a scheduled task is for: exactly what it may use while nobody is there, and the folder that it reads. */
export const ceilingDigest = (ceiling: RunCeiling, projectId: string | null): string => digestOf([ceiling, projectId]);

/** Digits and the place of the point: the same for `10`, `10.0` and `1e1`. */
function exactly(number: string): string {
  const [, sign, whole = '', rest = '', power = '0'] = /^(-?)(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(number) ?? [];
  const digits = `${whole}${rest}`.replace(/^0+/, '');
  if (!digits) return '0';
  const short = digits.replace(/0+$/, '');
  return `${sign}${short}e${Number(power) - rest.length + digits.length - short.length}`;
}

function countNames(value: unknown, levels = MAX_LEVELS): number {
  if (typeof value !== 'object' || value === null) return 0;
  if (levels === 0) throw new Error('This has too many levels.');
  const inner = Object.values(value).reduce<number>((sum, item) => sum + countNames(item, levels - 1), 0);
  return inner + (Array.isArray(value) ? 0 : Object.keys(value).length);
}

/**
 * Reads JSON that means the same to everybody who reads it. What the owner sees, what a yes is for and what a service
 * gets are made from this one value. Throws, with a sentence for the agent, where programs would read different things.
 */
export function parseExactly(json: string): unknown {
  // First, because looking at every value one by one needs a sensible number of levels.
  const names = countNames(JSON.parse(json));
  const value: unknown = JSON.parse(json, (name: string, inner: unknown, seen?: { source?: string }) => {
    if (name === '__proto__') throw new Error('The name __proto__ is not possible here.');
    if (typeof inner === 'number' && seen?.source !== undefined && exactly(seen.source) !== exactly(String(inner))) {
      throw new Error(`The number ${seen.source.slice(0, 40)} is too long to be exact. Send it as text.`);
    }
    return inner;
  });
  let named = 0;
  for (const [, colon] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"\s*(:)?/g)) if (colon) named += 1;
  if (named !== names) throw new Error('A name stands there twice.');
  return value;
}
