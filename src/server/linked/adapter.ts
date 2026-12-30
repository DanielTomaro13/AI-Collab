import { ERROR_CODES } from '../../shared/errors.js';
import { goneHealth } from '../../shared/linked.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  LinkedId,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { OpenLink } from './types.js';

/** Asks one linked AI. Until that is built it says that the AI is not linked here, and sends nothing. */
export class LinkedAdapter implements ProviderAdapter {
  readonly transport = 'linked';

  constructor(
    readonly id: LinkedId,
    /** Read each time, because the owner may change the row while the app runs. */
    private readonly health: () => ProviderHealth = () => goneHealth(id),
  ) {}

  get capabilities(): ProviderCapabilities {
    return this.health().capabilities;
  }

  async healthCheck(): Promise<ProviderHealth> {
    return this.health();
  }

  async *streamTurn(_req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    yield {
      type: 'error',
      code: ERROR_CODES.AI_NOT_LINKED,
      message: `${agentName(this.id)} is not linked here.`,
      retryable: false,
    };
  }
}

export interface TryStep {
  step: 'loading' | 'reading' | 'answered' | 'failed';
  /** For the owner, when it failed. */
  words?: string;
  /** What the page adds to the money of the day. */
  costUsd?: number;
  /** Tokens in a second, when the server told enough to know it. */
  speed?: { reads: number; writes: number };
}

/**
 * The test before an AI is switched on: one short question, with the link that it is given. So an AI that is still off
 * and a new key can be tested. It writes nothing to the database.
 */
export async function* tryOut(
  _link: OpenLink,
  _deps: { contextBudgetTokens: number },
  _signal: AbortSignal,
): AsyncGenerator<TryStep, void, void> {
  yield { step: 'failed', words: 'Linked AIs cannot be asked yet.' };
}
