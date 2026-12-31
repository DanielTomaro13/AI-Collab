import { ERROR_CODES } from '../../shared/errors.js';
import { describeNotReady } from '../../shared/readiness.js';
import { isBuiltIn, type LeftOut, type RunMode } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { OnRunCompleteContext } from '../hooks/registry.js';

export const DAY_SECONDS = 24 * 60 * 60;

const DONE: Record<RunMode, string> = {
  parallel: 'The answers are ready',
  council: 'The agents have worked it out',
  relay: 'The relay is finished',
  collaborate: 'The team is done',
};

const NOT_READY_CODES: Partial<Record<string, LeftOut['why']>> = {
  [ERROR_CODES.CLI_SUBSCRIPTION_CAP]: 'limit',
  [ERROR_CODES.API_QUOTA_EXCEEDED]: 'limit',
  [ERROR_CODES.CLI_AUTH_EXPIRED]: 'login',
  [ERROR_CODES.CLI_NOT_FOUND]: 'missing',
  [ERROR_CODES.CIRCUIT_OPEN]: 'rest',
};

/** A linked AI has a key instead of a login, and its computer can be asleep. */
const LINKED_CODES: typeof NOT_READY_CODES = {
  ...NOT_READY_CODES,
  [ERROR_CODES.API_AUTH_INVALID]: 'login',
  [ERROR_CODES.AI_AWAY]: 'away',
};

/** Why one agent stopped, when the owner can do something about it or knows how long to wait. */
function whatStopped({ failedAgent, errorCode, untilMs }: OnRunCompleteContext): string | null {
  const why = (failedAgent && !isBuiltIn(failedAgent) ? LINKED_CODES : NOT_READY_CODES)[errorCode ?? ''];
  return failedAgent && why ? describeNotReady({ agent: failedAgent, why, untilMs }) : null;
}

export interface RunFiles {
  /** Changed files that the owner has to look at. */
  waiting?: number;
  /** Finished files out of a workspace. */
  made?: number;
}

/**
 * One line for the lock screen. Never contains the question, the conversation's name, the name of a
 * file or an answer.
 */
export function describeRunNews(ctx: OnRunCompleteContext, { waiting = 0, made = 0 }: RunFiles = {}): string {
  const news = describeEnd(ctx);
  if (ctx.status !== 'completed' && ctx.status !== 'completed_degraded') return news;
  const files = [
    waiting > 0 ? (waiting === 1 ? '1 file is waiting for you.' : `${waiting} files are waiting for you.`) : '',
    made > 0 ? (made === 1 ? '1 file is ready for you.' : `${made} files are ready for you.`) : '',
  ].filter(Boolean);
  return files.length > 0 ? [`${news.replace(/\.$/, '')}.`, ...files].join(' ') : news;
}

function describeEnd(ctx: OnRunCompleteContext): string {
  const { selectedAgents, status, mode } = ctx;
  if (status === 'waiting_steer') {
    return ctx.asksQuestions ? 'The team has questions for you' : "Your team's plan is ready to check";
  }
  if (status === 'paused_on_error') {
    const who = ctx.failedAgent ? agentName(ctx.failedAgent) : 'An agent';
    return `${whatStopped(ctx) ?? `${who} could not do its step`}. Choose how to go on.`;
  }
  if (status !== 'completed' && status !== 'completed_degraded') {
    if (ctx.errorCode === ERROR_CODES.MACHINE_ENDED) return 'The workspace stopped before the answer was finished. Open the app to go on.';
    return whatStopped(ctx) ?? 'It did not work. Open the app to try again.';
  }

  const [only, another] = selectedAgents;
  const done = only && !another ? `${agentName(only)} has answered` : DONE[mode];
  if (ctx.consensus === 'split') {
    return ctx.hasPendingDecision ? 'The agents disagree. A decision waits for you.' : 'The agents are done, but they disagree';
  }
  if (ctx.hasPendingDecision) return `${done}. A decision waits for you.`;
  return status === 'completed_degraded' ? `${done}, but not everything worked` : done;
}

/** How long the message may still reach a phone that is off or out of range. */
export function newsLifetimeSeconds(ctx: OnRunCompleteContext, now = Date.now()): number {
  if (ctx.status !== 'waiting_steer' || !ctx.untilMs) return DAY_SECONDS;
  return Math.max(0, Math.round((ctx.untilMs - now) / 1000));
}
