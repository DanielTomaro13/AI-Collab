import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { refusal } from './refuse.js';
import type { Library } from './types.js';

export type { Library } from './types.js';

export interface LibraryDeps {
  config: AppConfig;
  repo: Repository;
  logger: Logger;
}

/** Holds nothing. */
export const NO_LIBRARY: Library = {
  list: () => [],
  get: () => undefined,
  textOf: () => undefined,
  save: () => {
    throw refusal('gone', 404);
  },
  remove: () => {},
};

export function createLibrary(_deps: LibraryDeps): Library {
  return { ...NO_LIBRARY };
}
