import type { MessageRecord, ProviderId, RunRoundRecord } from '../../shared/types.js';
import { AGENT_META } from './format.js';
import { namePeers } from './readable.js';

/**
 * Which agent a critique means by `proposal_A` and so on. Every reviewer gets the others in an
 * order of its own, and a critique that was repeated saw a new one that is not stored.
 */
export function readPeers(
  critique: MessageRecord,
  messages: MessageRecord[],
  rounds: RunRoundRecord[]
): Record<string, ProviderId> {
  const { agentId, roundId } = critique;
  const labels = rounds.find((r) => r.id === roundId)?.labelMapJson;
  const attempts = messages.filter(
    (m) => m.kind === 'critique' && m.agentId === agentId && m.roundId === roundId
  );
  if (!agentId || !labels || attempts.length !== 1) return {};
  try {
    return (JSON.parse(labels) as Record<string, Record<string, ProviderId>>)[agentId] ?? {};
  } catch {
    return {};
  }
}

/** A message keeps its named copy, so that a finished run is not drawn again without a reason. */
const namedCopies = new WeakMap<MessageRecord, { names: string; copy: MessageRecord }>();

/** The agents know each other by letters only. The owner reads names. */
export function withPeerNames(
  messages: MessageRecord[],
  rounds: RunRoundRecord[]
): MessageRecord[] {
  if (!messages.some((m) => m.kind === 'critique')) return messages;
  return messages.map((m) => {
    if (m.kind !== 'critique') return m;
    const names: Record<string, string> = {};
    for (const [label, id] of Object.entries(readPeers(m, messages, rounds))) {
      names[label] = AGENT_META[id]?.name ?? id;
    }
    const key = JSON.stringify(names);
    const known = namedCopies.get(m);
    if (known?.names === key) return known.copy;
    const copy = {
      ...m,
      content: namePeers(m.content, names),
      parsedVerdictJson: m.parsedVerdictJson && namePeers(m.parsedVerdictJson, names),
    };
    namedCopies.set(m, { names: key, copy });
    return copy;
  });
}
