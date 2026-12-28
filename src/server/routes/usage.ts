import type { Env, Hono, MiddlewareHandler } from 'hono';
import { UsageService, type UsageServiceDeps } from '../adapters/usage.js';

/** `GET /api/usage`: how much of each plan is left. `?refresh=1` also asks the CLIs. */
export function registerUsageRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  deps: UsageServiceDeps,
): void {
  const usage = new UsageService(deps);
  app.get('/api/usage', authed, async (c) => {
    const refresh = c.req.query('refresh');
    return c.json(await usage.getOverview(refresh === '1' || refresh === 'true'));
  });
}
