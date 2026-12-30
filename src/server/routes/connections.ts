import type { Hono, MiddlewareHandler } from 'hono';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { AuthContext } from '../security/auth.js';
import type { AppEnv, PartDeps } from './parts.js';

/** What the rest of the routes needs from those of the connections. */
export interface ConnectionDoor {
  /**
   * For a conversation that is about to begin with connections on. Throws unless this device was allowed each of them
   * just before. What it returns switches them on in the new conversation, which uses the permission up.
   */
  forNewThread(ids: readonly string[], auth: AuthContext): (threadId: string) => void;
}

/** None yet, so each of them answers 404. */
export function registerConnectionRoutes(_app: Hono<AppEnv>, _authed: MiddlewareHandler<AppEnv>, _deps: PartDeps): ConnectionDoor {
  return {
    forNewThread(ids) {
      if (ids.length === 0) return () => {};
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Switch the connection on once more.',
        status: 403,
        problem: 'switch_on_again',
      });
    },
  };
}
