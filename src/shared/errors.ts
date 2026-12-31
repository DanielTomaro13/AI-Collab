import type { FileProblem } from './changes.js';
import type { ConnectionCode } from './connections.js';
import type { LibraryCode } from './library-words.js';
import type { MachineCode } from './machines.js';
import type { MemoryLine } from './memory.js';
import { isBuiltIn, type LinkedId, type ProviderId } from './types.js';
import { agentName, formatMoment } from './wording.js';

/** The detail of an answer that ended because its project folder was out of reach, not switched off. */
export const FOLDER_AWAY = 'The project folder cannot be found right now.';

export const ERROR_CODES = {
  CLI_NOT_FOUND: 'CLI_NOT_FOUND',
  CLI_AUTH_EXPIRED: 'CLI_AUTH_EXPIRED',
  CLI_SUBSCRIPTION_CAP: 'CLI_SUBSCRIPTION_CAP',
  CLI_TIMEOUT_WALL: 'CLI_TIMEOUT_WALL',
  CLI_TIMEOUT_STALL: 'CLI_TIMEOUT_STALL',
  CLI_EXIT_NONZERO: 'CLI_EXIT_NONZERO',
  CLI_PARSE_ERROR: 'CLI_PARSE_ERROR',
  CLI_MODEL_UNAVAILABLE: 'CLI_MODEL_UNAVAILABLE',
  MODEL_NO_ANSWER: 'MODEL_NO_ANSWER',
  /** The computer or the company of a linked AI did not answer. */
  AI_AWAY: 'AI_AWAY',
  /** It was removed, switched off, or linked on another Mac. */
  AI_NOT_LINKED: 'AI_NOT_LINKED',
  /** Auto would take a company that the screen did not name. The answer lists them in `companies`. */
  AI_ASK_FIRST: 'AI_ASK_FIRST',
  /** The owner took away what the agent was using for this answer. */
  ACCESS_LOWERED: 'ACCESS_LOWERED',
  /** The workspace could not start, or it ended before the answer did. The detail says why. */
  MACHINE_ENDED: 'MACHINE_ENDED',
  SANDBOX_ERROR: 'SANDBOX_ERROR',
  API_KEY_MISSING: 'API_KEY_MISSING',
  API_AUTH_INVALID: 'API_AUTH_INVALID',
  API_RATE_LIMITED: 'API_RATE_LIMITED',
  API_QUOTA_EXCEEDED: 'API_QUOTA_EXCEEDED',
  API_UPSTREAM_ERROR: 'API_UPSTREAM_ERROR',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  SECRET_DETECTED: 'SECRET_DETECTED',
  RUN_ABORTED: 'RUN_ABORTED',
  RUN_CONFLICT: 'RUN_CONFLICT',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  CONTEXT_BUDGET_EXCEEDED: 'CONTEXT_BUDGET_EXCEEDED',
  AUTH_UNPAIRED: 'AUTH_UNPAIRED',
  AUTH_PIN_LOCKED: 'AUTH_PIN_LOCKED',
  TAILSCALE_USER_DENIED: 'TAILSCALE_USER_DENIED',
  TAILSCALE_FUNNEL_BLOCKED: 'TAILSCALE_FUNNEL_BLOCKED',
  FORBIDDEN_HOST: 'FORBIDDEN_HOST',
  CSRF_REJECTED: 'CSRF_REJECTED',
  /** A change was not looked at, or it is not the version that was looked at. */
  CHANGES_OUTDATED: 'CHANGES_OUTDATED',
  /** The folder is not open for changes, or it cannot be found. */
  CHANGES_CLOSED: 'CHANGES_CLOSED',
  /** Other changes have to be decided or finished first. */
  CHANGES_WAITING: 'CHANGES_WAITING',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** What is wrong with the Tailscale account of a device whose address is right. */
export type AccountProblem = 'account_not_allowed' | 'no_account_allowed' | 'account_changed';

export interface ApiErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    provider?: ProviderId;
    retryable: boolean;
    actionHint?: string;
    resetsAtMs?: number;
    /** The files that are in the way. */
    files?: FileProblem[];
    reason?: AccountProblem;
    /** What is wrong with something from the library, with a connection or with a workspace. */
    problem?: LibraryCode | ConnectionCode | MachineCode;
    /** Whom Auto would ask now for money. Nobody was asked yet: sent again with these in `shownCompanies` it goes on. */
    companies?: LinkedId[];
    /** The newest version of a remembered line that another device changed in the meantime. */
    line?: MemoryLine;
  };
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly provider?: ProviderId;
  readonly retryable: boolean;
  readonly actionHint?: string;
  readonly resetsAtMs?: number;
  readonly files?: FileProblem[];
  readonly reason?: AccountProblem;
  readonly problem?: LibraryCode | ConnectionCode | MachineCode;
  readonly companies?: LinkedId[];
  readonly line?: MemoryLine;

  constructor(opts: {
    code: ErrorCode;
    message: string;
    status?: number;
    provider?: ProviderId;
    retryable?: boolean;
    actionHint?: string;
    resetsAtMs?: number;
    files?: FileProblem[];
    reason?: AccountProblem;
    problem?: LibraryCode | ConnectionCode | MachineCode;
    companies?: LinkedId[];
    line?: MemoryLine;
  }) {
    super(opts.message);
    this.name = 'AppError';
    this.code = opts.code;
    this.status = opts.status ?? 500;
    this.provider = opts.provider;
    this.retryable = opts.retryable ?? false;
    this.actionHint = opts.actionHint;
    this.resetsAtMs = opts.resetsAtMs;
    this.files = opts.files;
    this.reason = opts.reason;
    this.problem = opts.problem;
    this.companies = opts.companies;
    this.line = opts.line;
  }

  toEnvelope(): ApiErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.provider ? { provider: this.provider } : {}),
        retryable: this.retryable,
        ...(this.actionHint ? { actionHint: this.actionHint } : {}),
        ...(this.resetsAtMs ? { resetsAtMs: this.resetsAtMs } : {}),
        ...(this.files ? { files: this.files } : {}),
        ...(this.reason ? { reason: this.reason } : {}),
        ...(this.problem ? { problem: this.problem } : {}),
        ...(this.companies ? { companies: this.companies } : {}),
        ...(this.line ? { line: this.line } : {}),
      },
    };
  }
}

/** The command, run on the Mac, that signs the provider's CLI in for AI-Collab. */
export function getLoginCommand(provider?: ProviderId): string {
  if (provider === 'claude') return 'claude auth login';
  if (provider === 'grok') return 'npm run grok:login';
  if (provider === 'codex') return 'npm run codex:login';
  return 'agy login';
}

/** What can be done about a linked AI. It has no program to sign in to and nothing in .env. Null: like everybody else. */
function linkedHint(code: string, name: string): string | null {
  const onMac = 'on your Mac with `npm run ais`';
  switch (code) {
    case ERROR_CODES.AI_AWAY:
      return 'Tap Retry when it is there again, or ask another agent.';
    case ERROR_CODES.AI_NOT_LINKED:
    case ERROR_CODES.CLI_NOT_FOUND:
      return `Look at ${name} ${onMac}, or ask another agent.`;
    case ERROR_CODES.CLI_AUTH_EXPIRED:
    case ERROR_CODES.API_KEY_MISSING:
    case ERROR_CODES.API_AUTH_INVALID:
      return `Enter a new key for ${name} ${onMac}, then tap Retry.`;
    case ERROR_CODES.CLI_SUBSCRIPTION_CAP:
    case ERROR_CODES.API_QUOTA_EXCEEDED:
      return `Top up your account with ${name}, or ask another agent.`;
    case ERROR_CODES.CLI_MODEL_UNAVAILABLE:
      return `Choose another model for ${name} ${onMac}.`;
    case ERROR_CODES.MODEL_NO_ANSWER:
      return 'Tap Retry or reword the message.';
    case ERROR_CODES.VALIDATION_ERROR:
      return 'If the message is very long, shorten it or start a new conversation.';
    case ERROR_CODES.API_RATE_LIMITED:
      return 'Wait a moment, then tap Retry, or ask another agent.';
    case ERROR_CODES.CONTEXT_BUDGET_EXCEEDED:
      return 'Shorten the message, start a new conversation, or ask another agent.';
    case ERROR_CODES.BUDGET_EXCEEDED:
      return `Your spending limit is reached. You see it, and what ${name} costs, ${onMac}.`;
    case ERROR_CODES.SECRET_DETECTED:
      return 'Take it out and send the text again. If it is not a real key or password, change it a little.';
    case ERROR_CODES.CLI_PARSE_ERROR:
    case ERROR_CODES.API_UPSTREAM_ERROR:
      return `Tap Retry. If it keeps happening, look at ${name} ${onMac}.`;
    default:
      return null;
  }
}

export function getActionHint(code: string, provider?: ProviderId, resetsAtMs?: number): string {
  const name = provider ? agentName(provider) : 'The agent';
  const ofLinked = provider && !isBuiltIn(provider) ? linkedHint(code, name) : null;
  if (ofLinked) return ofLinked;

  switch (code) {
    case ERROR_CODES.CLI_NOT_FOUND:
      if (provider === 'codex') {
        return 'ChatGPT is optional. To use it, install the Codex CLI on your Mac and run `npm run codex:login`.';
      }
      return `The program for ${name} was not found. Run \`npm run doctor\` on your Mac to see what is missing.`;
    case ERROR_CODES.CLI_AUTH_EXPIRED:
      return `Run \`${getLoginCommand(provider)}\` on your Mac to log in, then tap Retry.`;
    case ERROR_CODES.CLI_SUBSCRIPTION_CAP: {
      if (provider === 'codex') {
        const until = resetsAtMs ? `until ${formatMoment(resetsAtMs)}` : 'for the limit to reset';
        return `Wait ${until}, or ask another agent. Your ChatGPT account page shows what your plan includes.`;
      }
      const when = resetsAtMs ? ` (${formatMoment(resetsAtMs)})` : '';
      return `${name} can answer again when its limit resets${when}. Until then, ask another agent.`;
    }
    case ERROR_CODES.API_KEY_MISSING:
      return `There is no API key for ${name}. Add it to .env on your Mac, or use your subscription.`;
    case ERROR_CODES.API_AUTH_INVALID:
      return `Check the API key for ${name} in .env on your Mac, then restart AI-Collab.`;
    case ERROR_CODES.API_QUOTA_EXCEEDED:
      return `Add credit or raise the limit in your ${name} API account, or ask another agent.`;
    case ERROR_CODES.VALIDATION_ERROR:
      return `${name} did not accept this message. If it is very long, shorten it or start a new conversation.`;
    case ERROR_CODES.API_RATE_LIMITED:
      return `${name} is getting too many requests. Wait a moment, then tap Retry.`;
    case ERROR_CODES.CIRCUIT_OPEN: {
      const until = resetsAtMs && resetsAtMs > Date.now() ? formatMoment(resetsAtMs) : '';
      return until
        ? `${name} failed several times and takes a short break. Tap Retry after ${until}, or ask another agent.`
        : `${name} failed several times and took a short break. Tap Retry, or ask another agent.`;
    }
    case ERROR_CODES.PROVIDER_UNAVAILABLE:
      return 'Ask another agent instead.';
    case ERROR_CODES.CLI_PARSE_ERROR:
      return `${name} replied in a way AI-Collab could not read. Tap Retry. If it keeps happening, update the CLI on your Mac.`;
    case ERROR_CODES.CLI_MODEL_UNAVAILABLE:
      if (provider === 'codex') {
        return 'Set CODEX_MODEL_FAST and CODEX_MODEL_DEEP in .env to `default`, or to models your ChatGPT plan offers, then restart AI-Collab.';
      }
      if (provider === 'grok') {
        return 'The configured model name is not one Grok knows. Run `grok models` on your Mac, set GROK_MODEL_FAST and GROK_MODEL_DEEP in .env to names it lists, then restart AI-Collab. For the paid API, set GROK_API_MODEL_FAST and GROK_API_MODEL_DEEP.';
      }
      if (provider) {
        const prefix = provider.toUpperCase();
        return `The configured model name is not one ${name} knows, or your account does not include it. Correct ${prefix}_MODEL_FAST and ${prefix}_MODEL_DEEP in .env, or ${prefix}_API_MODEL_FAST and ${prefix}_API_MODEL_DEEP for the paid API, then restart AI-Collab.`;
      }
      return 'Correct the model names in .env, then restart AI-Collab.';
    case ERROR_CODES.MODEL_NO_ANSWER:
      return `${name} stopped before writing an answer. Tap Retry or reword the message. If an API reply ran out of room, raise MAX_OUTPUT_TOKENS in .env, then restart AI-Collab.`;
    case ERROR_CODES.ACCESS_LOWERED:
      return `Tap Retry to ask again. ${name} then uses only what is still there.`;
    case ERROR_CODES.MACHINE_ENDED:
      return `Tap Retry, and ${name} goes on with the files that are in the workspace.`;
    case ERROR_CODES.CLI_TIMEOUT_STALL:
      return `${name} went quiet before it was finished. Tap Retry, or choose Fast.`;
    case ERROR_CODES.CLI_TIMEOUT_WALL:
      return `${name} needed more time than allowed. Tap Retry, or ask for less at once.`;
    case ERROR_CODES.BUDGET_EXCEEDED:
      return 'Your spending limit is reached. To allow more, raise MAX_RUN_COST_USD or MAX_DAILY_COST_USD in .env on your Mac.';
    case ERROR_CODES.SECRET_DETECTED:
      return 'Take it out and send the text again. If it is not a real key or password, change it a little. SECRET_GUARD_MODE in .env sets what happens with such text.';
    default:
      return 'Tap Retry. If it keeps happening, run `npm run doctor` on your Mac.';
  }
}
