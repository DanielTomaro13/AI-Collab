import { AppError, ERROR_CODES } from '../../../shared/errors.js';
import type { ProjectDoors } from './types.js';

const none = async (): Promise<never> => {
  throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'There is no project in the workspace.', status: 404 });
};

/** Where no conversation has a project in its workspace. It changes nothing for anybody. */
export const NO_PROJECTS: ProjectDoors = {
  offer: none,
  choose: none,
  change: none,
  takeOut: async () => {},
  lookNow: none,
  of: () => null,
  mayWorkThere: () => true,
  tellIfNew: () => {},
};
