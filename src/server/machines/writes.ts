import type { MachineLine } from './line.js';

/** Only these leave everything as it is. Whatever a line learns later counts as writing until it stands here. */
const READS: ReadonlySet<PropertyKey> = new Set(['look', 'read', 'list', 'pieces', 'walk', 'stop', 'stopAll', 'sync', 'close']);

/**
 * The line for what the app does itself, such as putting in files or a project. `writes` is called before each request that can
 * change something in there, so that nobody has to think of it. The steps of an AI are written down one by one and need no such line.
 */
export function tellingWrites(line: MachineLine, writes: () => void): MachineLine {
  return new Proxy(line, {
    get(it, name) {
      const value: unknown = Reflect.get(it, name, it);
      if (typeof value !== 'function') return value;
      return (...given: unknown[]): unknown => {
        if (!READS.has(name)) writes();
        return Reflect.apply(value, it, given);
      };
    },
  });
}
