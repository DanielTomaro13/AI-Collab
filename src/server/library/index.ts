import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { refusal } from './refuse.js';
import { readShipped } from './shipped.js';
import { LibraryStore } from './store.js';
import type { Library } from './types.js';

export type { Library } from './types.js';

export interface LibraryDeps {
  config: AppConfig;
  repo: Repository;
  logger: Logger;
  /** Where the things that come with the app lie. */
  libraryDir?: string;
}

/** Holds nothing. */
export const NO_LIBRARY: Library = {
  list: () => [],
  get: () => undefined,
  textOf: () => undefined,
  used: () => {},
  save: () => {
    throw refusal('gone', 404);
  },
  remove: () => {},
};

/** Lies beside `src`, in the source as in the built app. */
const LIBRARY_DIR = fileURLToPath(new URL('../../../library', import.meta.url));

/** What comes with the app is read once, here. What the owner made is read at each call. */
export function createLibrary({ config, repo, logger, libraryDir = LIBRARY_DIR }: LibraryDeps): Library {
  const originals = readShipped(libraryDir, (file, problem) =>
    logger.warn('library_file_left_out', { file, problem }),
  );
  return new LibraryStore(repo.db, originals, config);
}
