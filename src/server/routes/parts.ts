import type { AdapterRegistryLike } from '../adapters/types.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { Library } from '../library/types.js';
import type { Schedules } from '../schedules/types.js';
import type { AuthContext } from '../security/auth.js';
import type { WorkflowRunner } from '../workflows/types.js';

/** For routes that need to know which device asks: `c.get('auth').sessionId`. */
export type AppEnv = { Variables: { auth: AuthContext } };

/** What the routes of the library, of workflows and of scheduled tasks work with. */
export interface PartDeps {
  config: AppConfig;
  repo: Repository;
  adapters: AdapterRegistryLike;
  library: Library;
  workflows: WorkflowRunner;
  schedules: Schedules;
}
