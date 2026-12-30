import type { Hono, MiddlewareHandler } from 'hono';
import type { AppEnv, PartDeps } from './parts.js';

/** None yet, so each of them answers 404. */
export function registerWorkflowRoutes(_app: Hono<AppEnv>, _authed: MiddlewareHandler<AppEnv>, _deps: PartDeps): void {}
