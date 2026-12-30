import { afterEach, describe, expect, it } from 'vitest';
import type { MessageRecord, ProviderId, RunRecord } from '../src/shared/types.js';
import { AGREEMENT_HEADING, splitFinalAnswer } from '../src/shared/final-answer.js';
import { describeDissent } from '../src/shared/wording.js';
import { buildCarryoverTurns } from '../src/server/orchestrator/context-budget.js';
import { isOnlyReview, withFinishedWork, withPartsFirst } from '../src/server/orchestrator/finished-work.js';
import { AGENTS, bootEngine, closeAll, fenced } from './engine-harness.js';

afterEach(closeAll);

const HEADING = `## ${AGREEMENT_HEADING}`;
const REQUEST = 'Draw a boat as an SVG';

const drawing = (name: string) =>
  `\`\`\`svg\n<svg viewBox="0 0 9 9">\n${Array.from({ length: 12 }, (_, i) => `  <circle id="${name}${i}" r="1"/>`).join('\n')}\n</svg>\n\`\`\``;

const drafts = [
  { agentId: 'claude' as const, content: drawing('claude_boat') },
  { agentId: 'grok' as const, content: drawing('grok_boat') },
];

/** What final answers looked like that left out the work. */
const REVIEW = [
  '## Consensus',
  'All drafts show a boat from the side.',
  '## Recommended Action',
  "Use Grok's SVG as the base and add Claude's flag:",
  '```svg\n<path d="M1 1"/>\n```',
].join('\n\n');

const GOOD = `${drawing('final')}\n\n${HEADING}\n\nGrok changed its mind.`;

describe('the two parts of a final answer', () => {
  it('are told apart by the last heading outside of code', () => {
    expect(splitFinalAnswer(`WORK\n\n${HEADING}\n\n- All agreed.`)).toEqual({ work: 'WORK', agreement: '- All agreed.' });
    expect(splitFinalAnswer(`WORK\n${HEADING}\nof the village\n\n**${AGREEMENT_HEADING}**\nNone.`)).toEqual({
      work: `WORK\n${HEADING}\nof the village`,
      agreement: 'None.',
    });
    const inCode = `\`\`\`md\n${HEADING}\n\`\`\``;
    expect(splitFinalAnswer(inCode)).toEqual({ work: inCode, agreement: '' });
    expect(splitFinalAnswer('An answer from before.')).toEqual({ work: 'An answer from before.', agreement: '' });
  });

  it('are told apart whatever code the work holds, and however the heading is written', () => {
    const works = [
      '```markdown\n# Tool\n```sh\nnpm i\n```\nThat is all.\n```',
      'Run\n```npm i```\nand wait.',
      '1. Do this:\n- ```js\n  go()\n  ```',
      '```svg\n<svg/>',
    ];
    for (const work of works) {
      expect(splitFinalAnswer(`${work}\n\n${HEADING}\n\nNone.`)).toEqual({ work, agreement: 'None.' });
    }
    for (const heading of [`## **${AGREEMENT_HEADING}**`, `### 2. ${AGREEMENT_HEADING}:`, `_${AGREEMENT_HEADING}_`]) {
      expect(splitFinalAnswer(`WORK\n\n${heading}\n\nNone.`)).toEqual({ work: 'WORK', agreement: 'None.' });
    }
  });
});

describe('a final answer that only reviews the drafts', () => {
  it('is recognised by what it lacks, and finished work is left alone', () => {
    expect(isOnlyReview(REVIEW, drafts, REQUEST)).toBe(true);
    expect(isOnlyReview(`${HEADING}\n\nAll agreed.`, drafts, REQUEST)).toBe(true);
    expect(isOnlyReview(GOOD, drafts, REQUEST)).toBe(false);
    // Short, but it is the one answer that was asked for.
    const names = [{ agentId: 'claude' as const, content: `Lumivora. ${'Because. '.repeat(40)}` }];
    expect(isOnlyReview(`Lumivora\n\n${HEADING}\n\nClaude agreed.`, names, 'One name, please')).toBe(false);
    expect(isOnlyReview('Take the name that Claude suggests.', names, 'One name, please')).toBe(true);
    // The request itself is about the agents.
    expect(isOnlyReview('Claude.', names, 'Who is faster, Claude or Grok?')).toBe(false);
    expect(isOnlyReview("Go with Grok's name.", names, 'Find a name each, then tell me whose is best')).toBe(false);
  });

  it('is not seen in a short answer that names an agent', () => {
    const long = (answer: string) => `${answer} ${'It is said in many books. '.repeat(30)}`;
    const answers = [
      { agentId: 'claude' as const, content: long('Yes, in 1933.') },
      { agentId: 'grok' as const, content: long('No, in 1932.') },
    ];
    for (const answer of ['No. It opened in 1932, not in 1933 as Claude first wrote.', 'Use a kettle, as Claude and Grok say.']) {
      expect(isOnlyReview(answer, answers, 'Did the bridge open in 1933')).toBe(false);
    }
    const code = `\`\`\`js\n${'go();\n'.repeat(8)}\`\`\``;
    const withCode = answers.map((draft) => ({ ...draft, content: `${draft.content}\n\n${code}` }));
    expect(isOnlyReview('Yes. The worry of Grok is unfounded.', withCode, 'Does this loop end?')).toBe(false);
    expect(isOnlyReview('Claude and Grok wrote the same loop.', withCode, 'Write a loop that ends')).toBe(true);
    expect(isOnlyReview('Use the loop of Grok.', withCode, 'Can you write a loop that ends?')).toBe(true);
  });

  it('gets the draft the agents rated best, or else the first', () => {
    const complete = (verdicts: Array<{ ranking?: string[] } | null>, previous?: string) =>
      withFinishedWork(REVIEW, { request: REQUEST, drafts, verdicts, previous });
    const rated = complete([{ ranking: ['grok', 'claude'] }, null, { ranking: ['grok', 'claude'] }]);
    expect(splitFinalAnswer(rated).work).toBe(drafts[1]!.content);
    expect(splitFinalAnswer(rated).agreement).toContain('the draft of Grok');
    expect(splitFinalAnswer(rated).agreement).toContain(REVIEW);
    expect(splitFinalAnswer(complete([null])).work).toBe(drafts[0]!.content);
    expect(splitFinalAnswer(complete([], GOOD)).work).toBe(drawing('final'));
    expect(splitFinalAnswer(complete([], REVIEW)).work).toBe(drafts[0]!.content);
  });
});

describe('Work It Out', () => {
  const verdict = { consensus: 'majority', confidence: 0.7 };

  async function council(final: () => string) {
    const t = await bootEngine();
    t.h.script = ({ phase, agent }) => {
      if (phase === 'draft') return drawing(`${agent}_boat`);
      if (phase === 'synthesis') return fenced(final(), 'ai-collab-verdict', verdict);
      return undefined;
    };
    const run = await t.finish((await t.start(t.thread().id, 'council', { content: REQUEST })).id);
    return { t, run, finals: () => t.messages(run.id, 'synthesis') };
  }

  it('asks for the finished work first, before and after the drafts, also when it is asked again', async () => {
    const { t, run } = await council(() => GOOD);
    await t.server.engine.runAnotherRound(run.id);
    await t.finish(run.id);
    await t.retry(t.messages(run.id, 'synthesis').at(-1)!.id);
    const asked = t.of('synthesis');
    expect(asked).toHaveLength(3);
    for (const call of asked) {
      expect(call.system).toMatch(/FIRST comes the finished work: exactly what the user asked for, complete/);
      expect(call.system).toContain(`THEN comes the line "${HEADING}"`);
      expect(call.system).toMatch(/what they agreed on, where they still differ, who changed their mind/);
      expect(call.prompt.lastIndexOf('first the finished work itself')).toBeGreaterThan(call.prompt.lastIndexOf('</peer_output>'));
    }
    expect(asked[1]!.system).toMatch(/finished work comes first again, whole and not as a list of changes/);
  });

  it('gives the writer whole what it builds on, also when not everything fits', async () => {
    const t = await bootEngine();
    const story = (name: string) => Array.from({ length: 1000 }, (_, i) => `${name}, day ${i + 1}: the sea was calm.`).join('\n');
    t.h.script = ({ phase, agent }) => {
      if (phase === 'draft') return story(agent);
      if (phase === 'critique') return fenced('Fine.', 'ai-collab-verdict', { stance: 'kept', ranking: ['grok', 'claude'] });
      if (phase === 'synthesis') return fenced(`${story('final')}\n\n${HEADING}\n\nNone.`, 'ai-collab-verdict', verdict);
      return undefined;
    };
    const run = await t.finish((await t.start(t.thread().id, 'council', { content: 'Write a long diary' })).id);
    await t.retry(t.messages(run.id, 'synthesis')[0]!.id);
    await t.server.engine.runAnotherRound(run.id);
    await t.finish(run.id);
    const holds = t.of('synthesis').map(({ prompt }) => ['claude', 'grok', 'final'].map((name) => prompt.includes(story(name))));
    expect(holds).toEqual([
      [false, true, false],
      [false, true, false],
      [false, false, true],
    ]);
    for (const { prompt } of t.of('synthesis')) expect(prompt).toContain('Build the finished work on a text without such a mark');
    expect(t.of('synthesis')[0]!.prompt.length).toBeLessThanOrEqual(24_000 * 4);
  });

  it('keeps a short answer that says who was wrong, and does not put a refuted draft before it', async () => {
    const t = await bootEngine();
    const answer = `No. It opened in 1932, not in 1933 as Claude first wrote.\n\n${HEADING}\n\nAll agree now.`;
    t.h.script = ({ phase }) => {
      if (phase === 'draft') return `Yes, it opened in 1933. ${'It is said in many books. '.repeat(20)}`;
      if (phase === 'synthesis') return fenced(answer, 'ai-collab-verdict', verdict);
      return undefined;
    };
    const run = await t.finish((await t.start(t.thread().id, 'council', { content: 'Did the bridge open in 1933?' })).id);
    expect(t.messages(run.id, 'synthesis')[0]!.content).toBe(answer);
  });

  it('gives the draft of an agent that is still there when another one failed', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'draft' && agent === 'claude';
    t.h.script = ({ phase, agent }) => {
      if (phase === 'draft') return drawing(`${agent}_boat`);
      if (phase === 'synthesis') return fenced(REVIEW, 'ai-collab-verdict', verdict);
      return undefined;
    };
    const run = await t.finish((await t.start(t.thread().id, 'council', { content: REQUEST })).id);
    expect(splitFinalAnswer(t.messages(run.id, 'synthesis')[0]!.content).work).toMatch(/id="(?:antigravity|grok)_boat11"/);
  });

  it('keeps a final answer that holds the work as it was written', async () => {
    const { finals } = await council(() => GOOD);
    expect(finals()[0]!.content).toBe(GOOD);
  });

  it('puts the work in front of a review, on the first try, when written again, and when asked again', async () => {
    const { t, run, finals } = await council(() => REVIEW);
    const holds = (message: MessageRecord, agent: ProviderId) => {
      const { work, agreement } = splitFinalAnswer(message.content);
      expect(work).toBe(drawing(`${agent}_boat`));
      expect(agreement).toContain(REVIEW);
      expect(JSON.parse(message.parsedVerdictJson!)).toMatchObject(verdict);
    };
    const first = t.messages(run.id, 'reply')[0]!.agentId!;
    holds(finals()[0]!, first);
    holds((await t.retry(finals()[0]!.id)).message!, first);
    expect((await t.api(`/api/runs/${run.id}/synthesize`, 'POST', {})).status).toBeLessThan(300);
    await t.finish(run.id);
    holds(finals().at(-1)!, first);
  });

  it('keeps the finished work through one more round that only talks about it', async () => {
    let round = 0;
    const { t, run, finals } = await council(() => ((round += 1) === 1 ? GOOD : REVIEW));
    await t.server.engine.runAnotherRound(run.id);
    await t.finish(run.id);
    const { work, agreement } = splitFinalAnswer(finals().at(-1)!.content);
    expect(work).toBe(drawing('final'));
    expect(agreement).toContain('from the answer before it');

    // A round that asks about the drafts gets its answer as it is.
    await t.server.engine.runAnotherRound(run.id, 'Which of the drafts is better, that of Claude or of Grok?');
    await t.finish(run.id);
    expect(finals().at(-1)!.content).toBe(REVIEW);
  });

  it('hands on the work of the answer before when the last round only compared the drafts', async () => {
    let round = 0;
    const { t, run } = await council(() => ((round += 1) === 1 ? GOOD : REVIEW));
    // Stored by an earlier version, which did not look at what the writer wrote.
    const old = t.messages(run.id, 'synthesis')[0]!;
    t.server.repo.createMessage({ ...old, id: undefined, content: REVIEW });
    const next = await t.start(run.threadId, 'parallel', { content: 'Make the sail red', selectedAgents: ['claude'] });
    await t.finish(next.id);
    expect(t.of('direct').at(-1)!.prompt).toContain('"final11"');
    expect(t.of('direct').at(-1)!.prompt).not.toContain('_boat11"');
  });

  it('is saved as a file with the work first, then the agreement, then how they got there', async () => {
    const { t, run } = await council(() => GOOD);
    const saved = await (await fetch(`${t.server.baseUrl}/api/threads/${run.threadId}/export`)).text();
    const parts = ['final0', AGREEMENT_HEADING, 'Majority verdict', 'How they got there', '_boat0'];
    const places = parts.map((part) => saved.indexOf(part));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('hands the finished work to the next question', async () => {
    const { t, run } = await council(() => REVIEW);
    const next = await t.start(run.threadId, 'parallel', { content: 'Make the sail red', selectedAgents: ['claude'] });
    await t.finish(next.id);
    expect(t.of('direct').at(-1)!.prompt).toContain('_boat11"');
  });
});

it('names who disagrees in a whole sentence', () => {
  expect(describeDissent(['grok'])).toBe('Grok sees it differently');
  expect(describeDissent(['claude', 'grok', 'claude'])).toBe('Claude and Grok see it differently');
  expect(describeDissent()).toBe('Not everyone agrees');
});

describe('what later questions know of earlier answers', () => {
  const run = (mode: RunRecord['mode']) => ({ id: 'r', mode, status: 'completed', startedAt: 1 }) as unknown as RunRecord;
  const message = (id: string, fields: Partial<MessageRecord>) =>
    ({ id, runId: 'r', role: 'assistant', status: 'completed', agentId: 'claude', createdAt: 1, ...fields }) as MessageRecord;
  const textOf = (mode: RunRecord['mode'], messages: MessageRecord[]) =>
    buildCarryoverTurns({
      runs: [run(mode)],
      messages: [message('p', { role: 'user', kind: 'prompt', agentId: null, content: REQUEST }), ...messages],
    })
      .flatMap((turn) => turn.items.map((item) => item.content))
      .join('\n');

  it('holds the best draft when a stored answer of Work It Out only reviews them', () => {
    const answers = drafts.map((draft, i) => message(`d${i}`, { kind: 'reply', ...draft }));
    const critique = message('c', { kind: 'critique', content: 'Fine.', parsedVerdictJson: '{"stance":"kept","ranking":["grok","claude"]}' });
    const old = textOf('council', [...answers, critique, message('s', { kind: 'synthesis', content: REVIEW })]);
    expect(old).toContain('grok_boat11');
    expect(old).toContain('Use Grok');
    expect(old).not.toContain('claude_boat11');
    const good = textOf('council', [...answers, critique, message('s', { kind: 'synthesis', content: GOOD })]);
    expect(good).toContain('final11');
    expect(good).not.toContain('grok_boat11');
  });

  it('holds every finished step of a Relay whose last step was left out', () => {
    const step = (id: string, content: string, status: MessageRecord['status'] = 'completed') =>
      message(id, { kind: 'relay_step', content, status });
    const cut = textOf('relay', [step('1', 'THE_DRAFT'), step('2', 'THE_REMARKS'), step('3', '', 'error')]);
    expect(cut).toContain('THE_DRAFT');
    expect(cut).toContain('THE_REMARKS');
    const whole = textOf('relay', [step('1', 'THE_DRAFT'), step('2', 'THE_REMARKS'), step('3', 'THE_RESULT')]);
    expect(whole).toContain('THE_RESULT');
    expect(whole).not.toContain('THE_DRAFT');
  });
});

describe('the final answer of a team by a small writer', () => {
  const PARTS = '## Food (Study)\n\nSoup.\n\n## Music (Shed)\n\nA band.';
  const WHO = '## What each agent contributed\n**Study**: The food.';

  it('has the parts first when it only says who did what', () => {
    for (const text of [WHO, `# Final answer\n\n${WHO}`, `**The answer:**\n\n${WHO}\n\n${WHO}`]) {
      expect(withPartsFirst(text, PARTS)).toBe(
        `${PARTS}\n\nThis time the final answer only said who did what, so the parts above are as each one wrote them.\n\n${text}`,
      );
    }
  });

  it('stays as it is when the work is there, or nobody was named', () => {
    for (const text of [`Soup and a band.\n\n${WHO}`, 'Soup and a band.', `**Soup** and a band.\n${WHO}`]) expect(withPartsFirst(text, PARTS)).toBe(text);
    expect(withPartsFirst(WHO, '')).toBe(WHO);
  });

  it('stays as it is when the work is short, or stands behind', () => {
    const last = `${WHO}\n\n## The party\n\nThere is soup for all, and then a band plays.`;
    for (const text of [`**Yes**\n\n${WHO}`, `## Budget\n\n**42**\n\n${WHO}`, `# We go.\n\n${WHO}`, last]) expect(withPartsFirst(text, PARTS), text).toBe(text);
    // The title that they were asked to find.
    expect(withPartsFirst(`# The Sea\n\n${WHO}`, '## Title (Study)\n\n**"The Sea"**')).toBe(`# The Sea\n\n${WHO}`);
    for (const text of [`# Our party\n\n---\n\n${WHO}`, `${WHO}\n\n## Open points\n\nNone.`]) expect(withPartsFirst(text, PARTS)).not.toBe(text);
  });

  it('is read quickly, whatever it looks like', () => {
    const began = performance.now();
    for (const line of ['\n', '**', ' ', '# ', '*\n']) withPartsFirst(`${line.repeat(100_000)}x\n${WHO}`, PARTS);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

describe('the last word of the other ways to work together', () => {
  it('Relay asks its last step for the finished work, also when that step is a critique', async () => {
    const t = await bootEngine();
    const relayConfig = [
      { agentId: 'claude' as const, role: 'Draft' },
      { agentId: 'grok' as const, role: 'Critique' },
    ];
    await t.finish((await t.start(t.thread().id, 'relay', { relayConfig, selectedAgents: ['claude', 'grok'] })).id);
    const [first, second] = t.of('relay');
    expect(second!.system).toMatch(/begin with the finished work, whole and in the form the user asked for/);
    expect(first!.system).not.toMatch(/begin with the finished work/);
  });

  it('Work Together asks for the deliverable before who did what', async () => {
    const t = await bootEngine();
    await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: AGENTS })).id);
    const { system } = t.of('converge')[0]!;
    expect(system).toMatch(/Begin with the finished deliverable itself, whole/);
    expect(system.indexOf('Begin with the finished deliverable')).toBeLessThan(system.indexOf('## What each agent contributed'));
  });
});
