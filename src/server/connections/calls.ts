import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { CallWatch, ToolAnswer } from './gateway.js';
import type { ConnectionStore } from './store.js';
import type { TurnTool } from './turn-tools.js';
import type { GatewayTurn, OpenService } from './types.js';

export interface CallDeps {
  store: ConnectionStore;
  config: AppConfig;
  logger: Logger;
  openService: OpenService;
  /** A question came or went. `waiting` counts those of the conversation. */
  publish(event: { threadId: string; runId: string; messageId: string; waiting: number }): void;
  notify(what: 'question' | 'sign_in', threadId: string): void;
  now(): number;
}

/** The calls of one turn. It still answers from here: nothing is asked, sent or noted down. */
export class TurnCalls {
  constructor(
    _deps: CallDeps,
    _turn: GatewayTurn,
    private readonly tools: readonly TurnTool[],
  ) {}

  async call(given: string, args: unknown, _watch: CallWatch): Promise<ToolAnswer> {
    const tool = this.tools.find((known) => known.given === given);
    if (!tool) return { text: 'There is no such tool.', isError: true };
    return { text: `[${tool.connection.name}, ${tool.title}. A stand-in, nothing was sent.]\n${JSON.stringify(args)}`, isError: false };
  }
}
