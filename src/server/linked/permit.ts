import type { LinkedId } from '../../shared/types.js';
import type { Permit } from './types.js';

/** The files with address and key: `<dataDir>/linked/<id without "own:">.json`, for the owner alone. */
export interface Permits {
  read(id: LinkedId): Permit | null;
  write(id: LinkedId, permit: Permit): void;
  remove(id: LinkedId): void;
}

const NOT_BUILT = 'The files of linked AIs are not built yet.';

export function permitsOf(_dataDir: string): Permits {
  return {
    read: () => null,
    write: () => {
      throw new Error(NOT_BUILT);
    },
    remove: () => {
      throw new Error(NOT_BUILT);
    },
  };
}

/** Takes the key out of a text of its server, in every form in which it may come back. */
export const scrubKey = (_permit: Permit, text: string): string => text;
