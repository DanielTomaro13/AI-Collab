import { z } from 'zod';
import { MessageSkillsSchema } from './library.js';
import { MACHINE_LIMITS } from './machines.js';
import { parseMentions, type LinkedMention } from './mentions.js';
import type { ThreadTeam } from './saved-teams.js';
import {
  CouncilConfigSchema,
  ProviderIdSchema,
  QualityTierSchema,
  RelayStepConfigSchema,
  RoutingPolicySchema,
  RunModeSchema,
  type ProviderId,
} from './types.js';
import { MessageAttachmentsSchema } from './text-files.js';

/** A message as it was in the message box, with everything that was chosen for it. */
export const MessageForLaterSchema = z.object({
  content: z.string().max(100_000),
  mode: RunModeSchema.optional(),
  quality: QualityTierSchema.optional(),
  routing: RoutingPolicySchema.optional(),
  selectedAgents: z.array(ProviderIdSchema).min(1).max(4).optional(),
  councilConfig: CouncilConfigSchema.partial().optional(),
  relayConfig: z.array(RelayStepConfigSchema).max(6).optional(),
  attachments: MessageAttachmentsSchema.optional(),
  /** Files for the workspace, by the ids they got when they were given. */
  givenFiles: z.array(z.string().min(1).max(64)).max(MACHINE_LIMITS.filesInMessage).optional(),
  skills: MessageSkillsSchema.optional(),
});
export type MessageForLater = z.infer<typeof MessageForLaterSchema> & {
  /** The team it was left with. The Mac adds it from the conversation. */
  team?: ThreadTeam | null;
};

export const WaitsForSchema = z.enum(['answer', 'agents']);
export type WaitsFor = z.infer<typeof WaitsForSchema>;

export const QueueMessageSchema = MessageForLaterSchema.extend({
  /** Chosen by the device, so that a repeated tap does not send the message twice. */
  id: z.string().trim().min(1).max(128),
  waitsFor: WaitsForSchema,
  /** Whose limits have to reset first. */
  agents: z.array(ProviderIdSchema).max(4).default([]),
})
  .refine((v) => v.content.trim().length > 0 || Boolean(v.attachments?.length || v.givenFiles?.length), {
    message: 'Write a message first.',
  })
  .refine((v) => v.waitsFor === 'answer' || v.agents.length > 0, {
    message: 'Say which agent the message waits for.',
  });
export type QueueMessage = z.infer<typeof QueueMessageSchema>;

/** What every device shows about the message that waits in a conversation. */
export interface WaitingMessage {
  id: string;
  text: string;
  pictures: number;
  files: number;
  waitsFor: WaitsFor;
  agents: ProviderId[];
  /** When the last of `agents` is back, as far as that is known. */
  untilMs: number | null;
  /** Why it was not sent. Then it does not wait any more. */
  problem: string | null;
}

/** The agents a message asks by name or by choice. Null when any agent may answer it. */
export function askedAgents(
  message: Pick<MessageForLater, 'content' | 'mode' | 'routing' | 'selectedAgents' | 'relayConfig'>,
  linked?: readonly LinkedMention[],
): ProviderId[] | null {
  const { mentionedAgents, hadAll } = parseMentions(message.content, linked);
  if (hadAll) return null;
  if (mentionedAgents) return mentionedAgents;
  if (message.routing === 'auto') return null;
  if (message.mode === 'relay' && message.relayConfig?.length) {
    return [...new Set(message.relayConfig.map((step) => step.agentId))];
  }
  return message.selectedAgents ?? null;
}

/**
 * Whose limits a message has to wait for, soonest first; empty when it can be sent now. `backAt` holds
 * the agents that are at their limit. Auto needs one agent, a team two, and any other way of working
 * all that were chosen. Somebody who is not set up is not waited for.
 */
export function agentsToWaitFor(
  message: Parameters<typeof askedAgents>[0],
  setUp: readonly ProviderId[],
  backAt: ReadonlyMap<ProviderId, number | null>,
  linked?: readonly LinkedMention[],
): ProviderId[] {
  const asked = askedAgents(message, linked);
  const candidates = asked?.filter((id) => setUp.includes(id)) ?? setUp;
  const limited = candidates.filter((id) => backAt.has(id));
  const needed = asked === null ? 1 : message.mode === 'collaborate' ? 2 : candidates.length;
  if (needed < candidates.length && limited.length < candidates.length) return [];
  const time = (id: ProviderId) => backAt.get(id) ?? Infinity;
  return limited.sort((a, b) => (time(a) === time(b) ? 0 : time(a) - time(b))).slice(0, needed);
}
