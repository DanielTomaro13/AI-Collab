import type { AdapterRegistryLike } from '../adapters/types.js';
import type { Clock } from '../clock.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { HookRegistry } from '../hooks/registry.js';
import { refusal } from '../library/refuse.js';
import type { Library } from '../library/types.js';
import type { Logger } from '../logger.js';
import type { OrchestrationEngine } from '../orchestrator/engine.js';
import type { ThreadEventBus } from '../orchestrator/event-bus.js';
import type { WebPushService } from '../push/web-push.js';
import { Runner } from './runner.js';
import type { WorkflowRunner } from './types.js';

export type { WorkflowRunner } from './types.js';

export interface WorkflowDeps {
  config: AppConfig;
  repo: Repository;
  adapters: AdapterRegistryLike;
  engine: OrchestrationEngine;
  eventBus: ThreadEventBus;
  hooks: HookRegistry;
  library: Library;
  push: WebPushService;
  clock: Clock;
  logger: Logger;
}

const refuse = (): never => {
  throw refusal('gone', 404);
};

/** Knows no workflow. */
export const NO_WORKFLOWS: WorkflowRunner = {
  begin: refuse,
  act: refuse,
  view: () => [],
  isBusy: () => false,
  onEnd: () => {},
  start: () => {},
  checkSoon: () => {},
  stop: () => {},
};

export const createWorkflowRunner = (deps: WorkflowDeps): WorkflowRunner => new Runner(deps);
