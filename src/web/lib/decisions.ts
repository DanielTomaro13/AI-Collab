import { ERROR_CODES } from '../../shared/errors.js';
import type { DecisionOption } from '../../shared/types.js';
import { ApiClientError } from './api.js';

/** Why a choice was not carried out, and what the owner can do about it. */
export interface DecisionProblem {
  text: string;
  fix?: { label: string; run: () => void };
}

export function decisionProblem(
  err: unknown,
  option: DecisionOption,
  openBrief: () => void
): DecisionProblem {
  if (!(err instanceof ApiClientError)) return { text: 'Could not save that. Try again.' };
  if (err.code === ERROR_CODES.RUN_CONFLICT) {
    return { text: 'An answer is still being written here. Choose again when it is finished.' };
  }
  const text = [err.message, err.actionHint].filter(Boolean).join(' ');
  return err.status === 422 && option.action === 'apply_brief'
    ? { text, fix: { label: 'Open Room Brief', run: openBrief } }
    : { text };
}
