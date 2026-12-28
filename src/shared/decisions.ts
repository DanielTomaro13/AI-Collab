import type { DecisionOption, RunMode } from './types.js';

export interface DecisionEffect {
  kind: 'brief' | 'round' | 'message';
  text: string;
}

/**
 * What choosing an option does. The card shows it before the choice and the server then does exactly
 * that, so both read it here.
 */
export function decisionEffect(
  option: DecisionOption,
  briefPatch: string | undefined,
  mode: RunMode | undefined,
): DecisionEffect {
  const own = option.promptText?.trim();
  if (option.action === 'apply_brief') {
    return { kind: 'brief', text: briefPatch?.trim() || own || `- Decision: ${option.label}` };
  }
  // Only a council has rounds. In another run the same choice is a new message.
  if (option.action === 'another_round' && mode === 'council') {
    return { kind: 'round', text: own || option.label };
  }
  return { kind: 'message', text: own || `Proceed with decision: ${option.label}` };
}
