import { describe, expect, it } from 'vitest';
import { CritiqueVerdictSchema, SynthesisVerdictSchema, TeamPlanSchema, TeamReviewSchema, type ProviderId, type WorkItemRecord } from '../src/shared/types.js';
import { setLinkedNames } from '../src/shared/wording.js';
import { isOnlyReview } from '../src/server/orchestrator/finished-work.js';
import {
  buildTeamPlanSystemPrompt,
  buildTeamReviewSystemPrompt,
  buildTeamSubtaskSystemPrompt,
  extractFencedTrailer,
  extractVerdictTrailer,
} from '../src/server/orchestrator/prompts.js';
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

describe('an example that is only repeated', () => {
  const o = { nonce: 'n1', lead: HOME.id, agentId: HOME.id, participants: ['claude', HOME.id] as ProviderId[], role: 'Writer', teammates: ['claude'] as ProviderId[] };

  it('is no plan, and still says that one is enough', () => {
    const read = (allowSolo: boolean) => extractFencedTrailer(buildTeamPlanSystemPrompt({ ...o, allowSolo }), 'ai-collab-plan', TeamPlanSchema, aliases).verdict;
    expect(read(false)).toBeNull();
    expect(read(true)).toEqual({
      goal: 'One good answer', execution: 'solo', soloAgent: HOME.id, needsRevisionRound: false, successCriteria: [], subtasks: [], sharedArtifactOutline: [],
    });
    const half = plan('qwen-at-home').replace('"Part 1"', '"..."').replace('"Ship it"', '"…"');
    expect(extractFencedTrailer(half, 'ai-collab-plan', TeamPlanSchema, aliases).verdict).toMatchObject({ goal: 'Write.', subtasks: [{ title: 'Write.' }] });
  });

  it('finds nothing in a review, and asks nobody anything', () => {
    const review = buildTeamReviewSystemPrompt({ ...o, checksFiles: true });
    expect(extractFencedTrailer(review, 'ai-collab-review', TeamReviewSchema).verdict).toMatchObject({ criticalGap: false, gaps: [], patchedSections: [], files: [] });
    expect(extractTeamNotes(buildTeamSubtaskSystemPrompt(o), aliases).notes).toBeNull();
    const text = '```ai-collab-review\n{"criticalGap":true,"gaps":["s2: ...","s2: The price is missing..."]}\n```';
    expect(extractFencedTrailer(text, 'ai-collab-review', TeamReviewSchema).verdict?.gaps).toEqual(['s2: The price is missing...']);
  });

  it('is nothing that one of the four does', () => {
    const gaps = '```ai-collab-review\n{"criticalGap":true,"gaps":["s2: ..."]}\n```';
    const review = (writer: ProviderId) => extractFencedTrailer(gaps, 'ai-collab-review', TeamReviewSchema, aliases, writer).verdict?.gaps;
    expect([review('claude'), review(HOME.id)]).toEqual([['s2: ...'], []]);
    const notes = '```ai-collab-notes\n{"decisions":["Dots: ..."]}\n```';
    const decided = (writer: ProviderId) => extractTeamNotes(notes, aliases, writer).notes?.decisions;
    expect([decided('grok'), decided(HOME.id)]).toEqual([['Dots: ...'], undefined]);
    const solo = '```ai-collab-plan\n{"goal":"...","execution":"solo","soloAgent":"claude","needsRevisionRound":false,"successCriteria":[],"subtasks":[],"sharedArtifactOutline":[]}\n```';
    const goal = (writer: ProviderId) => extractFencedTrailer(solo, 'ai-collab-plan', TeamPlanSchema, aliases, writer).verdict?.goal;
    expect([goal('codex'), goal(HOME.id)]).toEqual(['...', 'One good answer']);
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
