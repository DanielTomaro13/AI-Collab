import { describe, expect, it } from 'vitest';
import type { ProviderId } from '../src/shared/types.js';
import { setLinkedNames } from '../src/shared/wording.js';
import {
  buildCouncilRound2SystemPrompt,
  buildCouncilSynthesisSystemPrompt,
  buildDirectSystemPrompt,
  buildRelaySystemPrompt,
  buildTeamConvergeSystemPrompt,
  buildTeamPlanSystemPrompt,
  buildTeamReviewSystemPrompt,
  buildTeamSubtaskSystemPrompt,
} from '../src/server/orchestrator/prompts.js';
import { STUDY, linkedAi } from './linked-harness.js';

/** What stands in a prompt in place of the name of an agent. */

const STUDY_ID = STUDY.id!;
setLinkedNames([linkedAi(STUDY)]);
const nonce = 'n';

/** Every prompt that names agents, for one reader and those who take part. */
const promptsFor = (reader: ProviderId, participants: ProviderId[]): string[] => {
  const access = Object.fromEntries(participants.map((id) => [id, { web: true, files: false, changes: false }]));
  const shares = { [participants[0]!]: 'less', [participants[1]!]: 'more' } as const;
  const [teammate] = participants.filter((id) => id !== reader);
  return [
    buildDirectSystemPrompt({ agentId: reader }),
    buildCouncilRound2SystemPrompt({ nonce, anonymizePeers: false, agentId: reader, peers: [teammate!], rebuttalRound: 3 }),
    buildCouncilSynthesisSystemPrompt({ nonce, participants }),
    buildRelaySystemPrompt({
      role: 'Critique',
      stepIndex: 2,
      totalSteps: 2,
      nonce,
      skippedPriorSteps: [{ stepIndex: 1, role: 'Draft', agentId: participants[0]! }],
    }),
    buildTeamPlanSystemPrompt({ lead: reader, participants, nonce, allowSolo: true, access, shares }),
    buildTeamSubtaskSystemPrompt({ agentId: reader, role: 'Writer', nonce, teammates: [teammate!] }),
    buildTeamReviewSystemPrompt({ agentId: reader, nonce, authors: participants, access }),
    buildTeamConvergeSystemPrompt({ nonce, participants, access }),
  ];
};

describe('names in prompts', () => {
  it('are short names for linked AIs, and never their ids', () => {
    for (const reader of ['claude', STUDY_ID] as const) {
      for (const prompt of promptsFor(reader, [STUDY_ID, 'claude'])) expect(prompt).not.toContain('own:');
    }
    expect(promptsFor('claude', [STUDY_ID, 'claude'])[4]).toContain('Participants: [study, claude]');
  });

  it('are in examples those of somebody who takes part, when a linked AI reads them', () => {
    const [, rebuttal, , , plan, part] = promptsFor(STUDY_ID, [STUDY_ID, 'grok']);
    expect(rebuttal).toContain('(e.g. grok)');
    expect(plan).toContain('"soloAgent":"study"');
    expect(plan).toContain('"owner":"grok"');
    expect(part).toContain('"to":"grok"');
    expect(buildTeamPlanSystemPrompt({ lead: STUDY_ID, participants: [STUDY_ID], nonce })).toContain('"owner":"study"');
  });

  it('stay as they were for the four', () => {
    const [, rebuttal, , , plan] = promptsFor('grok', ['antigravity', 'grok']);
    expect(rebuttal).toContain('(e.g. claude)');
    expect(plan).toContain('"owner":"claude"');
  });
});
