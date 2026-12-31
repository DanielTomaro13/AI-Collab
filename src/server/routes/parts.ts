import type { AdapterRegistryLike } from '../adapters/types.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { ThreadEventBus } from '../orchestrator/event-bus.js';
import type { Library } from '../library/types.js';
import type { Machines } from '../machines/types.js';
import type { MemoryStore } from '../memory/store.js';
import type { Schedules } from '../schedules/types.js';
import type { AuthContext } from '../security/auth.js';
import type { WorkflowRunner } from '../workflows/types.js';

/** For routes that need to know which device asks: `c.get('auth').sessionId`. */
export type AppEnv = { Variables: { auth: AuthContext } };

/** What the routes of the library, of workflows, of scheduled tasks, of connections, of workspaces and of the memory work with. */
export interface PartDeps {
  config: AppConfig;
  repo: Repository;
  adapters: AdapterRegistryLike;
  library: Library;
  workflows: WorkflowRunner;
  schedules: Schedules;
  memory: MemoryStore;
  machines: Machines;
  /** Of the app itself, for the addresses at which a device may say yes. */
  getBoundPort(): number | undefined;
  /** Tells every open screen of a conversation. */
  publish: ThreadEventBus['publish'];
}
