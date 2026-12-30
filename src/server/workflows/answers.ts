import { ERROR_CODES } from '../../shared/errors.js';
import type { LibraryCode } from '../../shared/library-words.js';
import type { MessageRecord, ProviderId, RouteDecision } from '../../shared/types.js';
import type { Seat } from '../../shared/workflows.js';
import type { Repository } from '../db/repo.js';
import type { Try } from './store.js';

/** A seat with a finished text. */
export interface Answer extends Seat {
  runId: string;
}

export const isSameSeat = (a: Seat, b: Seat): boolean => a.step === b.step && a.place === b.place;

const isFinished = (m: MessageRecord): boolean =>
  m.role === 'assistant' && m.status === 'completed' && m.content.trim() !== '';

/** Every seat that has an answer, with the newest one, in the order of the steps. */
export function answersOf(repo: Repository, tries: readonly Try[]): Answer[] {
  let found: Answer[] = [];
  for (const { runId, seats } of tries) {
    if (!runId) continue;
    const by = repo.listMessagesByRun(runId).filter(isFinished).map((m) => m.agentId);
    const answered = seats.filter(({ agent }) => by.includes(agent));
    found = [...found.filter((old) => !answered.some((seat) => isSameSeat(seat, old))), ...answered.map((seat) => ({ ...seat, runId }))];
  }
  return found.sort((a, b) => a.step - b.step || a.place - b.place);
}

const CODE_OF_ERROR: Partial<Record<string, LibraryCode>> = {
  [ERROR_CODES.CLI_SUBSCRIPTION_CAP]: 'limit',
  [ERROR_CODES.API_QUOTA_EXCEEDED]: 'limit',
  [ERROR_CODES.CLI_AUTH_EXPIRED]: 'signed_out',
  [ERROR_CODES.API_AUTH_INVALID]: 'signed_out',
  [ERROR_CODES.RUN_ABORTED]: 'stopped',
};

/** Why this agent has not answered in a try that is over, or null when it has. */
export function whyNoAnswer(repo: Repository, one: Try, agent: ProviderId): LibraryCode | null {
  if (!one.runId) return one.why ?? 'agent_failed';
  const message = repo.listMessagesByRun(one.runId).filter((m) => m.role === 'assistant' && m.agentId === agent).at(-1);
  if (message && isFinished(message)) return null;
  const { routing } = (repo.getRun(one.runId)?.configSnapshot ?? {}) as { routing?: RouteDecision };
  const leftOut = routing?.leftOut?.find((who) => who.agent === agent)?.why;
  if (leftOut === 'limit') return 'limit';
  if (leftOut === 'login') return 'signed_out';
  const code = CODE_OF_ERROR[message?.errorCode ?? ''];
  // An app that closes breaks off its answers the same way as the owner does.
  if (code === 'stopped' && one.why === 'cut_off') return 'cut_off';
  return code ?? one.why ?? 'agent_failed';
}
