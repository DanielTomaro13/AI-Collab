import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ChangeRun, ChangeService } from './types.js';

function notFound(): never {
  throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'These changes no longer exist.', status: 404 });
}

/** For a run that has no copy: its agents read the folder itself and change nothing. */
export const NO_COPY: ChangeRun = {
  dir: null,
  problem: null,
  changed: () => [],
  material: () => ({ text: '', whole: [] }),
  startTurn: () => ({
    rules: '',
    show: (delta) => delta,
    take: (text) => ({ shown: text, followUp: null }),
    commit: async () => ({ changed: [], failed: [], activity: [], problem: null }),
  }),
  fileMeant: () => null,
  recordCheck: () => {},
  close: async () => {},
};

/** No copies and no changes: agents read the project folder itself, as they do without this feature. */
export const NO_CHANGES: ChangeService = {
  openRun: async () => NO_COPY,
  list: () => [],
  listApplied: () => [],
  rows: notFound,
  look: notFound,
  apply: async () => notFound(),
  undo: async () => notFound(),
  discard: notFound,
  recover: async () => {},
  giveUp: notFound,
  assertMayDelete: () => {},
  assertMayUse: () => {},
};
