import type { FileReason } from '../../shared/changes.js';
import { ownProblem, samePart } from './rules.js';
import type { KnowNames } from './types.js';

/** Names in the order in which they came: of several that are in the way, the first one says why. */
class Names {
  /** Each name with its place in the order. */
  readonly whole = new Map<string, number>();
  /** Each folder above them, with the place of the first name in it. */
  private readonly folders = new Map<string, number>();
  /** What lies in one folder, by its folder and `samePart`: how it is really written, with its first place. */
  private readonly alike = new Map<string, Map<string, number>>();
  private count = 0;

  add(name: string): void {
    const at = (this.count += 1);
    if (!this.whole.has(name)) this.whole.set(name, at);
    for (let path = name; ; ) {
      const cut = path.lastIndexOf('/');
      const folder = path.slice(0, Math.max(cut, 0));
      const part = path.slice(cut + 1);
      const key = `${folder}/${samePart(part)}`;
      const written = this.alike.get(key) ?? new Map<string, number>();
      this.alike.set(key, written);
      if (!written.has(part)) written.set(part, at);
      // Everything above a known folder is known as well.
      if (cut < 0 || this.folders.has(folder)) return;
      this.folders.set(folder, at);
      path = folder;
    }
  }

  /** The first name that is in the way of `wanted`: as one of its folders or the same, below it, or written differently. */
  inTheWayOf(wanted: string): { at: number; how: 'inside' | 'above' | 'same_name'; name: string } | null {
    let first: ReturnType<Names['inTheWayOf']> = null;
    const found = (at: number | undefined, how: 'inside' | 'above' | 'same_name', name: string): void => {
      if (at !== undefined && (first === null || at < first.at)) first = { at, how, name };
    };
    found(this.folders.get(wanted), 'above', wanted);
    let folder = '';
    for (const part of wanted.split('/')) {
      for (const [written, at] of this.alike.get(`${folder}/${samePart(part)}`) ?? []) {
        if (written !== part) found(at, 'same_name', written);
      }
      folder = folder ? `${folder}/${part}` : part;
      found(this.whole.get(folder), 'inside', folder);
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
      const isThere = files.whole.has(path);
      const own = ownProblem(path, isThere);
      if (own || isThere) return own;
      const out = left.inTheWayOf(path);
      if (out) return out.how === 'inside' ? reasons.get(out.name)! : out.how === 'above' ? 'not_a_file' : 'same_name';
      const other = files.inTheWayOf(path);
      return other && (other.how === 'same_name' ? 'same_name' : 'not_a_file');
    },
    add: (path) => {
      if (!files.whole.has(path)) files.add(path);
    },
  };
};
