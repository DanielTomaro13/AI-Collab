import type { FileReason } from '../../shared/changes.js';
import { ownProblem, samePart } from './rules.js';
import type { KnowNames } from './types.js';

/** One name in a folder, as it is written. */
interface Part {
  /** The place of the first name that goes through here. */
  at: number;
  /** The place of the name that ends here. */
  whole?: number;
  /** The place of the first name below it. */
  above?: number;
  below?: Folder;
}
/** By `samePart`, and then by how each of them is really written. */
type Folder = Map<string, Map<string, Part>>;

/** Names in the order in which they came: of several that are in the way, the first one says why. */
class Names {
  private readonly names = new Set<string>();
  private readonly top: Folder = new Map();
  private count = 0;

  has = (name: string): boolean => this.names.has(name);

  add(name: string): void {
    const at = (this.count += 1);
    this.names.add(name);
    const parts = name.split('/');
    let folder = this.top;
    parts.forEach((written, i) => {
      const same = samePart(written);
      const alike = folder.get(same) ?? new Map<string, Part>();
      folder.set(same, alike);
      const part: Part = alike.get(written) ?? { at };
      alike.set(written, part);
      if (i === parts.length - 1) part.whole ??= at;
      else {
        part.above ??= at;
        folder = part.below ??= new Map();
      }
    });
  }

  /** The first name that is in the way of `wanted`: as one of its folders or the same, below it, or written differently. */
  inTheWayOf(wanted: string): { at: number; how: 'inside' | 'above' | 'same_name'; name: string } | null {
    let first: ReturnType<Names['inTheWayOf']> = null;
    const found = (at: number | undefined, how: 'inside' | 'above' | 'same_name', name: string): void => {
      if (at !== undefined && (first === null || at < first.at)) first = { at, how, name };
    };
    const parts = wanted.split('/');
    let folder = this.top;
    // Only as far as there is something. Each folder is asked for one part of the name, so a long way down costs little.
    for (const [i, wantedPart] of parts.entries()) {
      const alike = folder.get(samePart(wantedPart));
      if (!alike) break;
      for (const [written, { at }] of alike) if (written !== wantedPart) found(at, 'same_name', written);
      const part = alike.get(wantedPart);
      if (part?.whole !== undefined) found(part.whole, 'inside', parts.slice(0, i + 1).join('/'));
      if (i === parts.length - 1) found(part?.above, 'above', wanted);
      if (!part?.below) break;
      folder = part.below;
    }
    return first;
  }
}

export const knownNames: KnowNames = (copy) => {
  const files = new Names();
  const left = new Names();
  const reasons = new Map<string, FileReason>();
  for (const { path, why } of copy.notCopied) {
    left.add(path);
    if (!reasons.has(path)) reasons.set(path, why);
  }
  for (const path of copy.files.keys()) files.add(path);
  return {
    problemOf(path) {
      const isThere = files.has(path);
      const own = ownProblem(path, isThere);
      if (own || isThere) return own;
      const out = left.inTheWayOf(path);
      if (out) return out.how === 'inside' ? reasons.get(out.name)! : out.how === 'above' ? 'not_a_file' : 'same_name';
      const other = files.inTheWayOf(path);
      return other && (other.how === 'same_name' ? 'same_name' : 'not_a_file');
    },
    add: (path) => {
      if (!files.has(path)) files.add(path);
    },
  };
};
