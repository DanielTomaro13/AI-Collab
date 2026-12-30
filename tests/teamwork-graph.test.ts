import { describe, expect, it } from 'vitest';
import {
  assembleArtifact,
  attributePatches,
  fitTexts,
  formatReview,
  matchPatchSection,
  resolveDependencies,
  runInDependencyOrder,
  sectionsNamedIn,
} from '../src/server/orchestrator/teamwork.js';
import type { ProviderId, TeamPlanSubtask, WorkItemRecord } from '../src/shared/types.js';

function subtask(id: string, dependsOn: string[] = [], title = `Title ${id}`): TeamPlanSubtask {
  return { id, title, owner: 'claude', role: 'Role', instructions: 'Do it.', dependsOn };
}

function item(subtaskId: string, title: string, owner: ProviderId): WorkItemRecord {
  return {
    id: `item-${subtaskId}`,
    runId: 'run',
    subtaskId,
    title,
    owner,
    role: 'Role',
    instructions: 'Do it.',
    status: 'completed',
  } as WorkItemRecord;
}

const items = [
  item('s1', 'Schema design', 'claude'),
  item('s2', 'Session store', 'antigravity'),
  item('s3', 'Threat list', 'grok'),
];

describe('resolveDependencies', () => {
  it('links by id or by title, whatever the case', () => {
    const graph = resolveDependencies([
      subtask('s1', [], 'Schema design'),
      subtask('s2', ['S1', ' schema design ']),
    ]);
    expect(graph.inputs).toEqual([[], [0]]);
    expect(graph.subtasks[1]!.dependsOn).toEqual(['s1']);
    expect(graph.dropped).toEqual([]);
  });

  it('drops unknown ids and self-references but only reports the unknown one as missing', () => {
    const graph = resolveDependencies([subtask('s1', ['s1', 's9'])]);
    expect(graph.inputs).toEqual([[]]);
    expect(graph.unavailable[0]).toHaveLength(1);
    expect(graph.unavailable[0]![0]).toContain('s9');
    expect(graph.dropped).toHaveLength(2);
  });

  it('opens a three-way cycle once and keeps the other links', () => {
    const graph = resolveDependencies([
      subtask('s1', ['s3']),
      subtask('s2', ['s1']),
      subtask('s3', ['s2']),
    ]);
    expect(graph.inputs).toEqual([[], [0], [1]]);
    expect(graph.dropped).toHaveLength(1);
  });

  it('keeps a subtask that only feeds from a cycle waiting for it', () => {
    const graph = resolveDependencies([
      subtask('s1', ['s2']),
      subtask('s2', ['s3']),
      subtask('s3', ['s2']),
    ]);
    expect(graph.inputs).toEqual([[1], [], [1]]);
  });

  it('opens separate cycles separately', () => {
    const graph = resolveDependencies([
      subtask('a1', ['a2']),
      subtask('a2', ['a1']),
      subtask('b1', ['b2']),
      subtask('b2', ['b1']),
    ]);
    expect(graph.inputs).toEqual([[], [0], [], [2]]);
    expect(graph.dropped).toHaveLength(2);
  });
});

describe('runInDependencyOrder', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('starts independent jobs together and dependent jobs after their inputs', async () => {
    const log: string[] = [];
    await runInDependencyOrder({
      inputs: [[2], [], []],
      waitLimitMs: 5000,
      run: async (i) => {
        log.push(`start ${i}`);
        await wait(10);
        log.push(`end ${i}`);
      },
    });
    expect(log.slice(0, 2).sort()).toEqual(['start 1', 'start 2']);
    expect(log.indexOf('start 0')).toBeGreaterThan(log.indexOf('end 2'));
  });

  it('runs every job exactly once when several share an input', async () => {
    const runs: number[] = [];
    await runInDependencyOrder({
      inputs: [[], [0], [0], [1, 2]],
      waitLimitMs: 5000,
      run: async (i) => void runs.push(i),
    });
    expect(runs.sort()).toEqual([0, 1, 2, 3]);
  });

  it('stops waiting at one deadline for the whole chain', async () => {
    const started: number[] = [];
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const all = runInDependencyOrder({
      inputs: [[], [0], [1]],
      waitLimitMs: 30,
      run: async (i) => {
        started.push(i);
        if (i === 0) await slow;
      },
    });
    await wait(150);
    // Both overdue jobs start at the deadline, in no particular order.
    expect([...started].sort()).toEqual([0, 1, 2]);
    release();
    await all;
  });

  it('waits longer by the time that the jobs before it waited for the owner', async () => {
    const started: number[] = [];
    const began = Date.now();
    let release = () => {};
    let heldMs: number | null = null;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const all = runInDependencyOrder({
      inputs: [[], [0], [1]],
      waitLimitMs: 150,
      // The first job waits for the owner from its start on, until it is told otherwise.
      ownerMs: (i) => (i === 0 ? (heldMs ?? Date.now() - began) : 0),
      run: async (i) => {
        started.push(i);
        if (i === 0) await slow;
      },
    });
    await wait(500);
    expect(started).toEqual([0]);
    // The owner has answered. From here on the job takes too long by itself.
    heldMs = Date.now() - began;
    await wait(500);
    expect([...started].sort()).toEqual([0, 1, 2]);
    release();
    await all;
  });
});

describe('fitTexts', () => {
  it('leaves everything whole while it fits', () => {
    expect(fitTexts(['a'.repeat(9000), 'b'], 9001)).toEqual(['a'.repeat(9000), 'b']);
  });

  it('trims only the longest texts and stays within the total', () => {
    const [long, short, longer] = fitTexts(
      ['a'.repeat(9000), 'b'.repeat(500), 'c'.repeat(20000)],
      8500,
    );
    expect(short).toBe('b'.repeat(500));
    expect(long!.length + short!.length + longer!.length).toBeLessThanOrEqual(8500);
    expect(long).toContain('truncated');
    expect(longer).toContain('truncated');
  });

  it('leaves the text that has to stay whole alone while the others keep some room', () => {
    const texts = ['a'.repeat(9000), 'b'.repeat(9000), 'c'.repeat(300)];
    const fitted = fitTexts(texts, 12_000, 1);
    expect(fitted[1]).toBe(texts[1]);
    expect(fitted[0]).toContain('truncated');
    expect(fitted[2]).toBe(texts[2]);
    expect(fitted.join('').length).toBeLessThanOrEqual(12_000);
    expect(fitTexts(texts, 9500, 1)[1]).toContain('truncated');
  });
});

describe('sectionsNamedIn and matchPatchSection', () => {
  it('matches ids as whole words, titles, and owners as a last resort', () => {
    const ids = (text: string) => sectionsNamedIn(text, items).map((i) => i.subtaskId);
    expect(ids('s2: tokens survive logout')).toEqual(['s2']);
    expect(ids('The schema design lacks an index')).toEqual(['s1']);
    expect(ids('Grok forgot CSRF')).toEqual(['s3']);
    expect(ids('Version vs2 is out of date')).toEqual([]);
    expect(ids('s1 and s3 disagree')).toEqual(['s1', 's3']);
  });

  it('does not read a bare number in prose as a numeric subtask id', () => {
    const numbered = [item('1', 'Schema design', 'claude'), item('2', 'Store', 'grok')];
    expect(sectionsNamedIn('Only 2 retries are allowed', numbered)).toEqual([]);
    expect(matchPatchSection('2', numbered)?.title).toBe('Store');
  });

  it('returns no section when the name fits several or none', () => {
    expect(matchPatchSection('## Session store (Antigravity)', items)?.subtaskId).toBe('s2');
    expect(matchPatchSection('schema', items)?.subtaskId).toBe('s1');
    expect(matchPatchSection('s1 and s2', items)).toBeNull();
    expect(matchPatchSection('Deployment', items)).toBeNull();
  });
});

describe('review and artifact formatting', () => {
  const reviews = [
    {
      agentId: 'grok' as const,
      prose: 'Prose from Grok.',
      review: {
        criticalGap: true,
        gaps: ['s2: no expiry', 's3: no CSRF', 'Tone varies'],
        patchedSections: [{ section: 's2', patch: 'Add an expiry.' }],
        confidence: 0.4,
      },
    },
    { agentId: 'claude' as const, prose: 'Only prose.', review: null },
  ];
  const patches = attributePatches(reviews, items);

  it('narrows a review to one section but keeps gaps that name none', () => {
    const text = formatReview(reviews[0]!, { item: items[1]!, items, patches });
    expect(text).toContain('s2: no expiry');
    expect(text).toContain('Tone varies');
    expect(text).not.toContain('s3: no CSRF');
    expect(text).toContain('Add an expiry.');
  });

  it('keeps the prose of a review without structured findings', () => {
    expect(formatReview(reviews[1]!)).toBe('Reviewer: Claude\n\nComments:\nOnly prose.');
  });

  it('marks a conflict only when different reviewers patch one section', () => {
    const sections = items.map((i) => ({ item: i, text: `Text ${i.subtaskId}` }));
    const twice = [
      ...patches,
      { reviewer: 'grok' as const, section: 's2', patch: 'Second idea.', itemId: items[1]!.id },
    ];
    expect(assembleArtifact(sections, twice)).not.toContain('CONFLICT');
    const both = [...twice, { ...twice[0]!, reviewer: 'claude' as const }];
    expect(assembleArtifact(sections, both)).toContain('CONFLICT: 2 reviewers');
  });
});
