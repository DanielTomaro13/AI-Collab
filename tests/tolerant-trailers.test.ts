import type { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  extractFencedTrailer,
  extractJsonObject,
  extractVerdictTrailer,
} from '../src/server/orchestrator/prompts.js';
import {
  CritiqueVerdictSchema,
  SynthesisVerdictSchema,
  TeamPlanSchema,
  TeamReviewSchema,
} from '../src/shared/types.js';

const PROSE = '### Notes\nVisible prose.';

type Tag = 'plan' | 'review' | 'critique' | 'synthesis';

const TRAILERS: Record<Tag, { tag: string; schema: z.ZodType<unknown> }> = {
  plan: { tag: 'ai-collab-plan', schema: TeamPlanSchema },
  review: { tag: 'ai-collab-review', schema: TeamReviewSchema },
  critique: { tag: 'ai-collab-verdict', schema: CritiqueVerdictSchema },
  synthesis: { tag: 'ai-collab-verdict', schema: SynthesisVerdictSchema },
};

function extract(kind: Tag, raw: string) {
  const { tag, schema } = TRAILERS[kind];
  return extractFencedTrailer(raw, tag, schema);
}

function fenced(kind: Tag, body: string): string {
  return `${PROSE}\n\n\`\`\`${TRAILERS[kind].tag}\n${body}\n\`\`\``;
}

function subtask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 's1',
    title: 'Schema',
    owner: 'claude',
    role: 'Architect',
    instructions: 'Design the schema.',
    dependsOn: [],
    ...overrides,
  };
}

function plan(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    goal: 'Ship it',
    execution: 'team',
    needsRevisionRound: false,
    successCriteria: ['Works'],
    subtasks: [subtask(), subtask({ id: 's2', title: 'Tests', owner: 'grok', role: 'Tester' })],
    sharedArtifactOutline: ['Schema', 'Tests'],
    ...overrides,
  });
}

const owners = (v: unknown) => (v as { subtasks: Array<{ owner: string }> }).subtasks.map((s) => s.owner);

/** Trailers whose content is usable once shortened, re-cased, or repaired. */
const ACCEPTED: Array<{ name: string; kind: Tag; body: string; check: (verdict: never) => void }> = [
  {
    name: 'plan: soloAgent is null',
    kind: 'plan',
    body: plan({ soloAgent: null }),
    check: (v) => expect(v).toMatchObject({ goal: 'Ship it', execution: 'team' }),
  },
  {
    name: 'plan: every optional field is null',
    kind: 'plan',
    body: plan({ soloAgent: null, needsRevisionRound: null, successCriteria: null, sharedArtifactOutline: null }),
    check: (v) =>
      expect(v).toMatchObject({ needsRevisionRound: false, successCriteria: [], sharedArtifactOutline: [] }),
  },
  {
    name: 'plan: owner written with a capital letter',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ owner: 'Claude' }), subtask({ id: 's2', owner: ' GROK ' })] }),
    check: (v) => expect(owners(v)).toEqual(['claude', 'grok']),
  },
  {
    name: 'plan: documented provider aliases gemini and agy',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ owner: 'Gemini' }), subtask({ id: 's2', owner: 'agy' })] }),
    check: (v) => expect(owners(v)).toEqual(['antigravity', 'antigravity']),
  },
  {
    name: 'plan: dependsOn is null',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ dependsOn: null })] }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ id: 's1', dependsOn: [] }] }),
  },
  {
    name: 'plan: dependsOn is a single string',
    kind: 'plan',
    body: plan({ subtasks: [subtask(), subtask({ id: 's2', dependsOn: 's1' })] }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ dependsOn: [] }, { dependsOn: ['s1'] }] }),
  },
  {
    name: 'plan: role of 90 characters is shortened',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ role: 'r'.repeat(90) })] }),
    check: (v) => {
      const role = (v as { subtasks: Array<{ role: string }> }).subtasks[0]!.role;
      expect(role).toHaveLength(80);
      expect(role.startsWith('rrrr')).toBe(true);
    },
  },
  {
    name: 'plan: numeric ids',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ id: 1 }), subtask({ id: 2, dependsOn: [1] })] }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ id: '1' }, { id: '2', dependsOn: ['1'] }] }),
  },
  {
    name: 'plan: twelve success criteria are cut to the first eight',
    kind: 'plan',
    body: plan({ successCriteria: Array.from({ length: 12 }, (_, i) => `criterion ${i + 1}`) }),
    check: (v) => {
      const list = (v as { successCriteria: string[] }).successCriteria;
      expect(list).toHaveLength(8);
      expect(list[7]).toBe('criterion 8');
    },
  },
  {
    name: 'plan: snake_case keys',
    kind: 'plan',
    body: JSON.stringify({
      goal: 'Ship it',
      execution: 'team',
      needs_revision_round: true,
      success_criteria: ['Works'],
      subtasks: [{ id: 's2', title: 'T', owner: 'grok', role: 'R', instructions: 'I', depends_on: ['s1'] }],
    }),
    check: (v) =>
      expect(v).toMatchObject({
        needsRevisionRound: true,
        successCriteria: ['Works'],
        subtasks: [{ dependsOn: ['s1'] }],
      }),
  },
  {
    name: 'plan: agent and description used for owner and instructions',
    kind: 'plan',
    body: plan({
      subtasks: [{ id: 's1', title: 'T', agent: 'claude', role: 'R', description: 'Do the thing.', dependsOn: [] }],
    }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ owner: 'claude', instructions: 'Do the thing.' }] }),
  },
  {
    name: 'plan: role is null',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ role: null })] }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ id: 's1', role: 'Specialist' }] }),
  },
  {
    name: 'plan: instructions given as a list of lines',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ instructions: ['First.', 'Then.'] })] }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ instructions: 'First.\nThen.' }] }),
  },
  {
    name: 'plan: goal is null',
    kind: 'plan',
    body: plan({ goal: null }),
    check: (v) => expect(v).toMatchObject({ goal: 'Schema; Tests' }),
  },
  {
    name: 'plan: execution is null but subtasks are listed',
    kind: 'plan',
    body: plan({ execution: null }),
    check: (v) => expect(v).toMatchObject({ execution: 'team' }),
  },
  {
    name: 'plan: one subtask names an unknown agent',
    kind: 'plan',
    body: plan({ subtasks: [subtask({ owner: 'backend-team' }), subtask({ id: 's2', owner: 'grok' })] }),
    check: (v) => expect(v).toMatchObject({ subtasks: [{ id: 's2', owner: 'grok' }] }),
  },
  {
    name: 'plan: one subtask is a bare string',
    kind: 'plan',
    body: plan({ subtasks: ['do some work', subtask()] }),
    check: (v) => expect(owners(v)).toEqual(['claude']),
  },
  {
    name: 'plan: trailing commas',
    kind: 'plan',
    body: '{"goal":"G","execution":"solo","soloAgent":"claude","successCriteria":["a","b",],"subtasks":[],}',
    check: (v) => expect(v).toMatchObject({ execution: 'solo', soloAgent: 'claude', successCriteria: ['a', 'b'] }),
  },
  {
    name: 'plan: line and block comments',
    kind: 'plan',
    body: [
      '{',
      '  // one owner is enough, "really" }',
      '  "goal": "See https://example.com/a // b", /* } */',
      '  "execution": "solo" // done',
      '}',
    ].join('\n'),
    check: (v) => expect(v).toMatchObject({ goal: 'See https://example.com/a // b', execution: 'solo' }),
  },
  {
    name: 'plan: wrapped in a single outer key',
    kind: 'plan',
    body: `{"plan":${plan()}}`,
    check: (v) => expect(v).toMatchObject({ goal: 'Ship it' }),
  },
  {
    name: 'review: criticalGap is null',
    kind: 'review',
    body: '{"criticalGap":null,"gaps":["No tests"],"patchedSections":null,"confidence":null}',
    check: (v) => expect(v).toEqual({ criticalGap: false, gaps: ['No tests'], patchedSections: [] }),
  },
  {
    name: 'review: criticalGap is the string "true"',
    kind: 'review',
    body: '{"criticalGap":"True","gaps":[],"patchedSections":[]}',
    check: (v) => expect(v).toMatchObject({ criticalGap: true }),
  },
  {
    name: 'review: gap of 401 characters',
    kind: 'review',
    body: JSON.stringify({ criticalGap: true, gaps: ['g'.repeat(401), 'short'], patchedSections: [] }),
    check: (v) => {
      const gaps = (v as { gaps: string[] }).gaps;
      expect(gaps.map((g) => g.length)).toEqual([400, 5]);
    },
  },
  {
    name: 'review: patch of 4,001 characters says it was shortened',
    kind: 'review',
    body: JSON.stringify({ criticalGap: false, patchedSections: [{ section: 'A', patch: `START ${'p'.repeat(3995)}` }] }),
    check: (v) => {
      const patch = (v as { patchedSections: Array<{ patch: string }> }).patchedSections[0]!.patch;
      expect(patch.length).toBeLessThanOrEqual(4000);
      expect(patch.startsWith('START ')).toBe(true);
      expect(patch).toMatch(/truncated \d+ chars/);
    },
  },
  {
    name: 'review: nine gaps are cut to eight',
    kind: 'review',
    body: JSON.stringify({ criticalGap: false, gaps: Array.from({ length: 9 }, (_, i) => `gap ${i}`) }),
    check: (v) => expect((v as { gaps: string[] }).gaps).toHaveLength(8),
  },
  {
    name: 'review: confidence given as a percentage number',
    kind: 'review',
    body: '{"criticalGap":false,"confidence":85}',
    check: (v) => expect(v).toMatchObject({ confidence: 0.85 }),
  },
  {
    name: 'review: one patch entry has no text',
    kind: 'review',
    body: '{"criticalGap":false,"patchedSections":[{"section":"A","patch":""},{"section":"B","patch":"Fix B"}]}',
    check: (v) => expect(v).toMatchObject({ patchedSections: [{ section: 'B', patch: 'Fix B' }] }),
  },
  {
    name: 'review: patchedSections is one object instead of a list',
    kind: 'review',
    body: '{"criticalGap":false,"patchedSections":{"section":"A","patch":"Fix A"}}',
    check: (v) => expect(v).toMatchObject({ patchedSections: [{ section: 'A', patch: 'Fix A' }] }),
  },
  {
    name: 'review: problems in files that are written in other forms',
    kind: 'review',
    body: JSON.stringify({
      criticalGap: false,
      files: [
        { file: 'a.js', issue: 'Tax twice.' },
        { problem: 'No total.' },
        'b.js: No price.',
        { path: 'c.js', problem: '' },
        'none',
      ],
    }),
    check: (v) =>
      expect((v as { files: unknown }).files).toEqual([
        { path: 'a.js', problem: 'Tax twice.' },
        { path: 'a file', problem: 'No total.' },
        { path: 'a file', problem: 'b.js: No price.' },
      ]),
  },
  {
    name: 'review: patch holds a code fence with an unbalanced brace',
    kind: 'review',
    body: JSON.stringify({
      criticalGap: false,
      gaps: [],
      patchedSections: [{ section: 'Loop', patch: 'Use:\n```js\nif (ready) {\n```\nthen continue }}}' }],
    }),
    check: (v) =>
      expect(v).toMatchObject({
        patchedSections: [{ patch: 'Use:\n```js\nif (ready) {\n```\nthen continue }}}' }],
      }),
  },
  {
    name: 'review: patch holds a code fence with raw line breaks',
    kind: 'review',
    body: '{"criticalGap":false,"patchedSections":[{"section":"Loop","patch":"```js\nif (ready) {\n```\nthen stop"}]}',
    check: (v) => expect(v).toMatchObject({ patchedSections: [{ patch: '```js\nif (ready) {\n```\nthen stop' }] }),
  },
  {
    name: 'critique: refuted_by is null',
    kind: 'critique',
    body: '{"stance":"kept","refuted_by":null,"ranking":["self","proposal_A"],"confidence":0.8,"top_risk":"Drift"}',
    check: (v) =>
      expect(v).toEqual({ stance: 'kept', ranking: ['self', 'proposal_A'], confidence: 0.8, top_risk: 'Drift' }),
  },
  {
    name: 'critique: stance in capitals',
    kind: 'critique',
    body: '{"stance":"REVISED","refuted_by":"proposal_A"}',
    check: (v) => expect(v).toEqual({ stance: 'revised', refuted_by: 'proposal_A' }),
  },
  {
    name: 'critique: confidence as "80%"',
    kind: 'critique',
    body: '{"stance":"merged","confidence":"80%"}',
    check: (v) => expect(v).toEqual({ stance: 'merged', confidence: 0.8 }),
  },
  {
    name: 'critique: confidence as a word',
    kind: 'critique',
    body: '{"stance":"merged","confidence":"high"}',
    check: (v) => expect(v).toEqual({ stance: 'merged' }),
  },
  {
    name: 'critique: single quotes and Python literals',
    kind: 'critique',
    body: "{'stance': 'kept', 'refuted_by': None, 'top_risk': 'It\\'s a \"soft\" limit'}",
    check: (v) => expect(v).toEqual({ stance: 'kept', top_risk: 'It\'s a "soft" limit' }),
  },
  {
    name: 'critique: unescaped quotation marks inside a string',
    kind: 'critique',
    body: '{"stance":"kept","top_risk":"The "fast" path fails"}',
    check: (v) => expect(v).toEqual({ stance: 'kept', top_risk: 'The "fast" path fails' }),
  },
  {
    name: 'critique: unquoted keys',
    kind: 'critique',
    body: '{stance: "kept", confidence: .7}',
    check: (v) => expect(v).toEqual({ stance: 'kept', confidence: 0.7 }),
  },
  {
    name: 'critique: seven rankings with one non-string',
    kind: 'critique',
    body: '{"stance":"kept","ranking":["a",null,"b","c","d","e","f"]}',
    check: (v) => expect(v).toEqual({ stance: 'kept', ranking: ['a', 'b', 'c', 'd', 'e'] }),
  },
  {
    name: 'synthesis: decision_card is null',
    kind: 'synthesis',
    body: '{"consensus":"majority","confidence":0.9,"dissent_by":[],"decision_card":null,"brief_patch":null}',
    check: (v) => expect(v).toEqual({ consensus: 'majority', confidence: 0.9, dissent_by: [] }),
  },
  {
    name: 'synthesis: dissent_note is null and dissent_by is mis-cased',
    kind: 'synthesis',
    body: '{"consensus":"Majority","dissent_by":["Grok"],"dissent_note":null}',
    check: (v) => expect(v).toEqual({ consensus: 'majority', dissent_by: ['grok'] }),
  },
  {
    name: 'synthesis: dissent_by uses the round label and repeats an agent',
    kind: 'synthesis',
    body: '{"consensus":"split","dissent_by":["grok_round2","grok","claude_round1"]}',
    check: (v) => expect(v).toEqual({ consensus: 'split', dissent_by: ['grok', 'claude'] }),
  },
  {
    name: 'synthesis: decision card with one usable option is dropped, not the verdict',
    kind: 'synthesis',
    body: '{"consensus":"split","recommended_action":"Go","decision_card":{"prompt":"?","options":[{"id":"a","label":"A"},{"id":"b"}]}}',
    check: (v) => expect(v).toEqual({ consensus: 'split', recommended_action: 'Go' }),
  },
  {
    name: 'synthesis: decision card options without ids and with a spaced action',
    kind: 'synthesis',
    body: '{"consensus":"split","decision_card":{"prompt":"Which?","options":[{"label":"A","action":"Another Round"},{"label":"B","promptText":null}]}}',
    check: (v) =>
      expect(v).toMatchObject({
        decision_card: {
          prompt: 'Which?',
          options: [
            { label: 'A', action: 'another_round' },
            { label: 'B', action: 'followup' },
          ],
        },
      }),
  },
  {
    name: 'synthesis: nine open questions, one too long',
    kind: 'synthesis',
    body: JSON.stringify({
      consensus: 'unanimous',
      open_questions: ['q'.repeat(500), ...Array.from({ length: 8 }, (_, i) => `q${i}`)],
    }),
    check: (v) => {
      const questions = (v as { open_questions: string[] }).open_questions;
      expect(questions).toHaveLength(6);
      expect(questions[0]).toHaveLength(300);
    },
  },
  {
    name: 'synthesis: "none" written into optional text fields',
    kind: 'synthesis',
    body: '{"consensus":"unanimous","dissent_by":"none","dissent_note":"None","brief_patch":"N/A","open_questions":["none"]}',
    check: (v) => expect(v).toEqual({ consensus: 'unanimous', open_questions: [] }),
  },
];

/** Recognised trailers that carry no usable value: rejected, but still hidden from the reader. */
const REJECTED: Array<{ name: string; kind: Tag; body: string }> = [
  { name: 'a list instead of an object', kind: 'critique', body: '[{"stance":"kept"}]' },
  { name: 'a quoted JSON string', kind: 'critique', body: '"{\\"stance\\":\\"kept\\"}"' },
  { name: 'a number', kind: 'critique', body: '42' },
  { name: 'plain words', kind: 'critique', body: 'I kept my stance.' },
  { name: 'an empty body', kind: 'critique', body: '' },
  { name: 'an empty object', kind: 'review', body: '{}' },
  { name: 'the template copied without choosing', kind: 'critique', body: '{"stance":"kept|revised|merged"}' },
  { name: 'an unknown stance', kind: 'critique', body: '{"stance":"undecided","confidence":0.4}' },
  { name: 'a null stance', kind: 'critique', body: '{"stance":null,"confidence":0.4}' },
  { name: 'JSON cut off part way', kind: 'plan', body: '{"goal":"G","execution":"team","subtasks":[{"id":"s1","titl' },
  { name: 'mismatched brackets', kind: 'plan', body: '{"goal":"G","execution":"solo","subtasks":[}]' },
  { name: 'an unknown execution mode', kind: 'plan', body: '{"goal":"G","execution":"later","subtasks":[]}' },
];

describe('tolerant trailer parsing', () => {
  it.each(ACCEPTED)('accepts $name', ({ kind, body, check }) => {
    const res = extract(kind, fenced(kind, body));
    expect(res.verdict).not.toBeNull();
    check(res.verdict as never);
    expect(TRAILERS[kind].schema.safeParse(res.verdict).success).toBe(true);
    expect(res.cleanText).toBe(PROSE);
  });

  it.each(REJECTED)('rejects $name and still removes the block', ({ kind, body }) => {
    const res = extract(kind, fenced(kind, body));
    expect(res.verdict).toBeNull();
    expect(res.rawJson).toBeNull();
    expect(res.cleanText).toBe(PROSE);
  });

  it('never turns an unknown agent name into a real owner', () => {
    const unknown = [
      'claud',
      'claude2',
      'claude, grok',
      'claude/grok',
      'not claude',
      'grok_round2',
      'antigravity-lead',
      'gemini or claude',
      'owner',
      '__proto__',
      'constructor',
      'toString',
      '',
      ' ',
      'null',
      0,
      1,
      true,
      ['claude'],
      { name: 'claude' },
    ];
    for (const owner of unknown) {
      const body = plan({ soloAgent: owner, subtasks: [subtask({ owner }), subtask({ id: 'ok', owner: 'grok' })] });
      const res = extractFencedTrailer(fenced('plan', body), 'ai-collab-plan', TeamPlanSchema);
      expect(res.verdict?.subtasks.map((s) => s.id), JSON.stringify(owner)).toEqual(['ok']);
      expect(res.verdict?.soloAgent, JSON.stringify(owner)).toBeUndefined();
    }
  });

  describe('team plans that lost every listed subtask', () => {
    const unknownOwners = (overrides: Record<string, unknown> = {}) =>
      plan({
        subtasks: ['Copilot', 'backend-team', 'claude-lead'].map((owner, i) => subtask({ id: `s${i}`, owner })),
        ...overrides,
      });

    it.each([
      ['a team plan', unknownOwners()],
      ['a plan without an execution mode', unknownOwners({ execution: null })],
      ['a plan inside an outer key', `{"plan":${unknownOwners()}}`],
      ['a single subtask that is not in a list', plan({ subtasks: subtask({ owner: 'Copilot' }) })],
    ])('are not used: %s', (_name, body) => {
      const res = extract('plan', fenced('plan', body));
      expect(res.verdict).toBeNull();
      expect(res.cleanText).toBe(PROSE);
    });

    it('are still used when the plan is for one agent', () => {
      const res = extract('plan', fenced('plan', unknownOwners({ execution: 'solo', soloAgent: 'grok' })));
      expect(res.verdict).toMatchObject({ execution: 'solo', soloAgent: 'grok', subtasks: [] });
    });

    it('do not include plans that listed none', () => {
      for (const subtasks of [[], null, [null], 'none']) {
        const res = extract('plan', fenced('plan', plan({ subtasks })));
        expect(res.verdict, JSON.stringify(subtasks)).toMatchObject({ execution: 'team', subtasks: [] });
      }
    });
  });

  it('ignores keys that are not part of the schema', () => {
    const body = '{"stance":"kept","__proto__":{"polluted":true},"constructor":{"x":1},"extra":[1]}';
    const res = extractVerdictTrailer(fenced('critique', body), CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('trailer detection', () => {
  const body = '{"stance":"kept","refuted_by":null}';
  const VARIANTS: Array<[string, string]> = [
    ['missing closing fence', `${PROSE}\n\n\`\`\`ai-collab-verdict\n${body}`],
    ['closing fence on the same line', `${PROSE}\n\n\`\`\`ai-collab-verdict ${body}\`\`\``],
    ['Windows line endings', `${PROSE}\n\n\`\`\`ai-collab-verdict\r\n${body}\r\n\`\`\`\r\n`],
    ['tilde fence', `${PROSE}\n\n~~~ai-collab-verdict\n${body}\n~~~`],
    ['four backticks', `${PROSE}\n\n\`\`\`\`ai-collab-verdict\n${body}\n\`\`\`\``],
    ['space before the tag', `${PROSE}\n\n\`\`\` ai-collab-verdict\n${body}\n\`\`\``],
    ['upper-case tag', `${PROSE}\n\n\`\`\`AI-COLLAB-VERDICT\n${body}\n\`\`\``],
    ['json before the tag', `${PROSE}\n\n\`\`\`json ai-collab-verdict\n${body}\n\`\`\``],
    ['json fence with the tag on the next line', `${PROSE}\n\n\`\`\`json\nai-collab-verdict\n${body}\n\`\`\``],
    ['tag as a label above a json fence', `${PROSE}\n\n**ai-collab-verdict**\n\`\`\`json\n${body}\n\`\`\``],
    ['tag as a label with no fence', `${PROSE}\n\nai-collab-verdict\n${body}`],
    ['extra closing brace', `${PROSE}\n\n\`\`\`ai-collab-verdict\n${body}}\n\`\`\``],
    ['remark inside the fence after the object', `${PROSE}\n\n\`\`\`ai-collab-verdict\n${body}\nEnd of verdict.\n\`\`\``],
    ['generic json fence', `${PROSE}\n\n\`\`\`json\n${body}\n\`\`\``],
    ['unlabelled fence', `${PROSE}\n\n\`\`\`\n${body}\n\`\`\``],
    ['no fence at all', `${PROSE}\n\n${body}`],
    ['the block written twice', `${PROSE}\n\n\`\`\`ai-collab-verdict\n${body}\n\`\`\`\n\n\`\`\`ai-collab-verdict\n${body}\n\`\`\``],
  ];

  it.each(VARIANTS)('reads and removes the trailer with %s', (_name, raw) => {
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(res.cleanText).toBe(PROSE);
  });

  it('keeps prose that follows the trailer', () => {
    const raw = `Before.\n\n\`\`\`ai-collab-verdict\n${body}\n\`\`\`\n\nAfter:\n\n\`\`\`js\nconst a = { b: 1 };\n\`\`\``;
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(res.cleanText).toBe('Before.\n\nAfter:\n\n```js\nconst a = { b: 1 };\n```');
  });

  it('keeps following prose when an unreadable trailer is removed', () => {
    const raw = `Before.\n\n\`\`\`ai-collab-verdict\n{"stance": oops oops\n\`\`\`\n\nAfter.\n\n\`\`\`js\nlet a = {};\n\`\`\``;
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toBeNull();
    expect(res.cleanText).toBe('Before.\n\nAfter.\n\n```js\nlet a = {};\n```');
  });

  it('removes an unreadable review whose patch holds raw code fences', () => {
    const raw = `Before.\n\n\`\`\`ai-collab-review\n{"criticalGap":false "patchedSections":[{"patch":"\n\`\`\`js\nfn() {\n\`\`\`\n"}]}\n\`\`\`\n\nAfter.`;
    const res = extractFencedTrailer(raw, 'ai-collab-review', TeamReviewSchema);
    expect(res.verdict).toBeNull();
    expect(res.cleanText).toBe('Before.\n\nAfter.');
  });

  it('keeps text after an unreadable trailer closed on the same line', () => {
    const res = extractVerdictTrailer('Before.\n\n```ai-collab-verdict {oops!}``` After.', CritiqueVerdictSchema);
    expect(res.verdict).toBeNull();
    expect(res.cleanText).toBe('Before.\n\nAfter.');
  });

  it('removes a labelled fence after an unmatched inline one', () => {
    const raw = `Type \`\`\` to open a block.\n\n\`\`\`json\n${body}\n\`\`\``;
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(res.cleanText).toBe('Type ``` to open a block.');
  });

  it('uses the last readable trailer when a later one is broken', () => {
    const raw = `Text.\n\n\`\`\`ai-collab-verdict\n{"stance":"revised"}\n\`\`\`\n\n\`\`\`ai-collab-verdict\n{"stance":\n\`\`\``;
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'revised' });
    expect(res.cleanText).toBe('Text.');
  });

  it('reads the trailer after prose with stray braces and quotation marks', () => {
    const raw = `Open with { and say "hi. Then {a, b} and it's {{ nested.\n\n${body}`;
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(res.cleanText).toBe('Open with { and say "hi. Then {a, b} and it\'s {{ nested.');
  });

  it('leaves unrelated JSON and mentions of the tag in the text', () => {
    const raw = 'The `ai-collab-verdict` block (```ai-collab-verdict```) is optional.\n\n```json\n{"name":"demo","version":1}\n```';
    const res = extractVerdictTrailer(raw, CritiqueVerdictSchema);
    expect(res.verdict).toBeNull();
    expect(res.cleanText).toBe(raw);
  });

  const QUOTED_LINES: Array<[string, string]> = [
    ['a string literal', "    '```ai-collab-verdict\\n' +\n    '{\"stance\":\"kept|revised|merged\"}\\n' +\n    '```'\n  );"],
    ['a doc comment', '/** Reads the ```ai-collab-verdict trailer. */\nexport function readVerdict(raw: string) {\n  return raw;\n}'],
    ['a line comment', 'const tag = verdictTag; // opens as ```ai-collab-plan\nconst size = 1;'],
    ['a string that ends inside the object', `const cut = '\`\`\`ai-collab-verdict {"stance":';\nconst size = 1;`],
    ['a string that ends with the tag', "const open = '```ai-collab-review';\nconst size = 1;"],
  ];

  it.each(QUOTED_LINES)('keeps quoted code that mentions a tag in %s', (_name, code) => {
    for (const fence of ['```', '~~~~']) {
      const answer = `It is built here:\n\n${fence}ts\n${code}\n${fence}\n\nThe caller adds the rest.`;
      const alone = extractVerdictTrailer(answer, CritiqueVerdictSchema);
      expect(alone).toEqual({ cleanText: answer, verdict: null, rawJson: null });
      const res = extractVerdictTrailer(`${answer}\n\n\`\`\`ai-collab-verdict\n${body}\n\`\`\``, CritiqueVerdictSchema);
      expect(res.verdict).toEqual({ stance: 'kept' });
      expect(res.cleanText).toBe(answer);
    }
  });

  const CODE = '```ts\nconst a = 1;\n```';
  it.each([
    ['', `\`\`\`ai-collab-verdict\n${body}\n\`\`\``, { stance: 'kept' }],
    [' on the same line', `\`\`\`ai-collab-verdict ${body}\`\`\``, { stance: 'kept' }],
    [' that cannot be read', '```ai-collab-verdict\n{"stance": oops oops\n```', null],
    [' that was cut off in the object', '```ai-collab-verdict\n{"stance":"ke', null],
    [' that was cut off after the tag', '```ai-collab-verdict\n', null],
  ])('removes a trailer%s that starts right after the last sentence', (_name, trailer, verdict) => {
    for (const prose of ['Done.', `${CODE}\n\nDone.`]) {
      for (const gap of ['', ' ']) {
        const res = extractVerdictTrailer(`${prose}${gap}${trailer}`, CritiqueVerdictSchema);
        expect(res.verdict).toEqual(verdict);
        expect(res.cleanText).toBe(prose);
      }
    }
  });

  it('knows whether a code block is open after removing other trailers', () => {
    const cut = `const cut = '\`\`\`ai-collab-verdict {"stance":';`;
    const quoted = `~~~ts\n\`\`\`ai-collab-verdict\n${body}\n\`\`\`\n${cut}\n~~~\n\nThat is all.`;
    expect(extractVerdictTrailer(quoted, CritiqueVerdictSchema).cleanText).toBe(`~~~ts\n\n${cut}\n~~~\n\nThat is all.`);

    const unclosed = `\`\`\`ai-collab-verdict\n${body}\n\nMore prose. \`\`\`ai-collab-verdict\n{"stance": oops`;
    const res = extractVerdictTrailer(unclosed, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(res.cleanText).toBe('More prose.');
  });

  it.each(['> ', '- ', '1. ', '  '])('removes an unreadable trailer whose fence follows "%s"', (marker) => {
    const res = extractVerdictTrailer(`Before.\n\n${marker}\`\`\`ai-collab-verdict\nI kept it.\n\`\`\``, CritiqueVerdictSchema);
    expect(res.verdict).toBeNull();
    expect(res.cleanText).toBe('Before.');
  });

  it('leaves unlabelled samples that only resemble a verdict in the text', () => {
    const samples: Array<[string, z.ZodType<unknown>]> = [
      ['Set it like this:\n\n```json\n{"consensus":"Majority","replicas":3}\n```\n\nThen restart.', SynthesisVerdictSchema],
      ['Set it like this:\n\n```json\n{"consensus":"Majority","replicas":3}\n```', SynthesisVerdictSchema],
      ['Send `{"stance":"keep"}` to keep it.', CritiqueVerdictSchema],
      ['Send `{"Stance":"kept"}` to keep it.', CritiqueVerdictSchema],
      ['```json\n{"settings":{"consensus":"majority"}}\n```', SynthesisVerdictSchema],
      ['```json\n{"critical_gap":"yes","gaps":[]}\n```', TeamReviewSchema],
    ];
    for (const [raw, schema] of samples) {
      const res = extractFencedTrailer(raw, schema === TeamReviewSchema ? 'ai-collab-review' : 'ai-collab-verdict', schema);
      expect(res, raw).toEqual({ cleanText: raw, verdict: null, rawJson: null });
    }
  });

  it('still repairs optional fields of an unlabelled verdict', () => {
    const raw = `${PROSE}\n\n\`\`\`json\n{"consensus":"majority","dissent_by":["Grok"],"decision_card":null,}\n\`\`\``;
    const res = extractVerdictTrailer(raw, SynthesisVerdictSchema);
    expect(res.verdict).toEqual({ consensus: 'majority', dissent_by: ['grok'] });
    expect(res.cleanText).toBe(PROSE);
  });

  it('does not guess a verdict from unlabelled JSON that lacks its required fields', () => {
    const raw = 'Example config:\n\n```json\n{"gaps":["a"],"confidence":0.5}\n```';
    const res = extractFencedTrailer(raw, 'ai-collab-review', TeamReviewSchema);
    expect(res.verdict).toBeNull();
    expect(res.cleanText).toBe(raw);
  });
});

describe('trailer scan cost', () => {
  const size = 150_000;
  const verdict = '```ai-collab-verdict\n{"stance":"kept"}\n```';
  const unit = (text: string, chars = size) => text.repeat(Math.ceil(chars / text.length));
  const NOISE: Array<[string, string]> = [
    ['closing braces', unit('}')],
    ['opening braces', unit('{')],
    ['alternating braces', unit('{}')],
    ['nested keys that never close', unit('{"a":')],
    ['nested lists that never close', unit('{"a":[')],
    ['unclosed strings', unit('{"')],
    ['quotation marks', unit('"')],
    ['backslashes in a string', `{"a":"${unit('\\')}`],
    ['backticks', unit('`')],
    ['spaces in an object', `{"a"${unit(' ')}`],
    ['spaces after the tag', `ai-collab-verdict${unit(' ')}`],
    ['repeated openings', unit('```ai-collab-verdict\n{"a":')],
    ['repeated inline openings', unit('x ```ai-collab-verdict {"a":"\n```\n')],
    ['repeated empty blocks', unit('x ```ai-collab-verdict {} ')],
    ['repeated tag mentions', unit('ai-collab-verdict ')],
    ['comments', `{${unit('/* a */')}`],
    ['source code', unit('function f(a) { if (a) { return { b: "c" }; } }\n')],
    ['trailers with an unclosed comment', unit('```ai-collab-review {/*\n', 4 * size)],
    ['trailers with an unclosed line comment', unit('```ai-collab-review {//\r', 4 * size)],
    ['unclosed comments', unit('{/*', 4 * size)],
    ['labels before unfinished trailers', unit('ai-collab-review {x\n```ai-collab-review {}\n', 4 * size)],
    ['quoted tags in an open code block', `\`\`\`ts\n${unit("'```ai-collab-review {' +\n", 4 * size)}`],
    ['inline trailers after code blocks', unit('```ts\n```\nx ```ai-collab-review {a\n', 4 * size)],
  ];

  it.each(NOISE)('stays fast on a long run of %s', (_name, noise) => {
    // Processor time, because other programs can hold a busy computer up. It grows with the length:
    // well under a second here. A scan that starts over at each mark takes many times the limit.
    const started = process.cpuUsage();
    const alone = extractVerdictTrailer(noise, CritiqueVerdictSchema);
    extractJsonObjectSafe(noise);
    const { user, system } = process.cpuUsage(started);
    expect(alone.verdict).toBeNull();
    expect((user + system) / 1000).toBeLessThan(2500);
  });

  it.each([
    ['closing braces', unit('}')],
    ['opening braces', unit('{')],
    ['source code', unit('function f(a) { if (a) { return { b: "c" }; } }\n')],
  ])('still reads a trailer after a long run of %s', (_name, noise) => {
    const res = extractVerdictTrailer(`${noise}\n\n${verdict}`, CritiqueVerdictSchema);
    expect(res.verdict).toEqual({ stance: 'kept' });
    expect(res.cleanText).toBe(noise.trim());
  });
});

function extractJsonObjectSafe(raw: string): unknown {
  try {
    return extractJsonObject(raw);
  } catch {
    return null;
  }
}

describe('extractJsonObject', () => {
  it('reads an object whose strings contain fences and braces', () => {
    const value = { outcome: 'single', reason: 'Shows ```js\nif (a) {\n``` to the user }' };
    expect(extractJsonObject(`Route:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``)).toEqual(value);
  });

  it('repairs trailing commas and comments', () => {
    expect(extractJsonObject('{"outcome":"team", // why\n"agents":["claude",],}')).toEqual({
      outcome: 'team',
      agents: ['claude'],
    });
  });

  it('prefers the last fenced object over later loose braces', () => {
    expect(extractJsonObject('```json\n{"outcome":"team"}\n```\nUse {} for defaults.')).toEqual({ outcome: 'team' });
  });

  it('throws when there is no object', () => {
    for (const raw of ['', 'no json here', '42', '{"a":', '}{']) {
      expect(() => extractJsonObject(raw)).toThrow('Model did not return JSON.');
    }
  });
});
