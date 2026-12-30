import { describe, expect, it } from 'vitest';
import { CritiqueVerdictSchema, SynthesisVerdictSchema, TeamPlanSchema, type ProviderId, type WorkItemRecord } from '../src/shared/types.js';
import { setLinkedNames } from '../src/shared/wording.js';
import { isOnlyReview } from '../src/server/orchestrator/finished-work.js';
import { extractFencedTrailer, extractVerdictTrailer } from '../src/server/orchestrator/prompts.js';
import { extractTeamNotes } from '../src/server/orchestrator/team-notes.js';
import { sectionsNamedIn } from '../src/server/orchestrator/teamwork.js';
import { aliasesOf } from '../src/server/orchestrator/trailer-json.js';
import { STUDY, linkedAi } from './linked-harness.js';

/** How agents name each other in what they write, when linked AIs take part. */

const HOME = linkedAi({ ...STUDY, id: 'own:home000001', name: 'Qwen (at home)', short: 'qwen-at-home' });
const AWAY = linkedAi({ ...STUDY, id: 'own:away000001', name: 'Not here' });
setLinkedNames([HOME, AWAY]);
const aliases = aliasesOf(['claude', HOME.id]);

const plan = (...owners: string[]): string => {
  const subtasks = owners.map((owner, i) => ({ id: `s${i + 1}`, title: `Part ${i + 1}`, owner, role: 'Writer', instructions: 'Write.' }));
  return `Plan\n\n\`\`\`ai-collab-plan\n${JSON.stringify({ goal: 'Ship it', execution: 'team', subtasks })}\n\`\`\``;
};
const ownersIn = (text: string, names = aliases): ProviderId[] | undefined =>
  extractFencedTrailer(text, 'ai-collab-plan', TeamPlanSchema, names).verdict?.subtasks.map(({ owner }) => owner);

describe('a linked AI in a trailer', () => {
  it('is found by its short name and by its name, whatever the case', () => {
    const { id } = HOME;
    expect(ownersIn(plan('qwen-at-home', 'Qwen (at home)', 'QWEN-AT-HOME ', 'Claude'))).toEqual([id, id, id, 'claude']);
    const verdict = '```ai-collab-verdict\n{"consensus":"split","dissent_by":["qwen-at-home_round2","grok"]}\n```';
    expect(extractVerdictTrailer(verdict, SynthesisVerdictSchema, aliases).verdict?.dissent_by).toEqual([id, 'grok']);
  });

  it('is nobody when it does not take part', () => {
    expect(ownersIn(plan('claude', 'not-here', 'Not here', AWAY.id))).toEqual(['claude']);
    const text = plan('claude', HOME.id, 'qwen-at-home');
    expect(ownersIn(text, aliasesOf(['claude']))).toEqual(['claude']);
    expect(extractFencedTrailer(text, 'ai-collab-plan', TeamPlanSchema).verdict?.subtasks).toHaveLength(1);
  });

  it('never takes the name of one of the four', () => {
    expect(ownersIn(plan('gemini', 'gpt'))).toEqual(['antigravity', 'codex']);
  });

  it('can be asked a question at the end of a section, with and without the tag', () => {
    const notes = JSON.stringify({ decisions: ['Blue'], question: { to: 'qwen-at-home', question: 'Which size?' } });
    const question = { to: HOME.id, question: 'Which size?' };
    expect(extractTeamNotes(`Text\n\n\`\`\`ai-collab-notes\n${notes}\n\`\`\``, aliases).notes).toMatchObject({ question });
    expect(extractTeamNotes(`Text\n\n${notes}`, aliases)).toMatchObject({ cleanText: 'Text', notes: { question } });
    // A question to nobody stays where the others see it.
    expect(extractTeamNotes(`Text\n\n${notes}`)).toEqual({ cleanText: `Text\n\n${notes}`, notes: null });
  });

  it('leaves other words of a verdict as they are', () => {
    const text = '```ai-collab-verdict\n{"stance":"kept","ranking":["proposal_A","self"]}\n```';
    expect(extractVerdictTrailer(text, CritiqueVerdictSchema, aliases).verdict?.ranking).toEqual(['proposal_A', 'self']);
  });
});

describe('a linked AI in a text', () => {
  it('stands for its section in a review', () => {
    const items = [
      { subtaskId: 's1', title: 'Beginning', owner: HOME.id },
      { subtaskId: 's2', title: 'End', owner: 'claude' },
    ] as WorkItemRecord[];
    for (const gap of ['The part of qwen-at-home is too short', 'Qwen (at home) forgot the date']) {
      expect(sectionsNamedIn(gap, items)).toEqual([items[0]]);
    }
  });

  it('is a sign that a final answer is only about the drafts', () => {
    const poem = 'Roses are red, violets are blue, and this is a poem that goes on for a while.';
    const drafts = [
      { agentId: HOME.id, content: poem },
      { agentId: 'claude' as const, content: `${poem} More of it.` },
    ];
    expect(isOnlyReview('Use the poem of qwen-at-home.', drafts, 'Write a poem')).toBe(true);
    expect(isOnlyReview('Use the poem of qwen-at-home.', drafts, 'Write a poem. Is Qwen (at home) better than qwen-at-home?')).toBe(false);
    expect(isOnlyReview(poem, drafts, 'Write a poem')).toBe(false);
  });
});
