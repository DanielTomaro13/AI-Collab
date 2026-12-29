import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHANGE_LIMITS } from '../src/shared/changes.js';
import type { ProviderId, TeamPlan, TeamPlanSubtask } from '../src/shared/types.js';
import { bootChanges, change, newFile } from './changes-engine.js';
import { AGENTS, closeAll, fenced, review, section, teamPlan, type Call } from './engine-harness.js';

afterEach(closeAll);

const part = (
  id: string,
  owner: ProviderId,
  files: string[] = [],
  more: Partial<TeamPlanSubtask> = {},
): TeamPlanSubtask => ({
  id,
  title: `Part ${id}`,
  owner,
  role: `Role ${id}`,
  instructions: `Do ${id}.`,
  dependsOn: [],
  ...(files.length > 0 ? { files } : {}),
  ...more,
});
const planOf = (subtasks: TeamPlanSubtask[], more: Partial<TeamPlan> = {}): string =>
  fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks, ...more }));

const cart = (call: Call, from = '[]', to = '[1]'): string =>
  change(call, 'src/cart.js', `export const cart = ${from};`, `export const cart = ${to};`);
const total = (call: Call): string =>
  change(call, 'src/total.js', 'export const total = 0;', 'export const total = 1;');

const TWO = [part('s1', 'claude', ['src/cart.js']), part('s2', 'grok', ['src/total.js'])];

/** Two parts with a file each, and whatever else a test needs. */
function script(more: (call: Call) => string | undefined = () => undefined, subtasks = TWO) {
  return (call: Call): string | undefined => {
    const own = more(call);
    if (own !== undefined) return own;
    if (call.phase === 'plan') return planOf(subtasks);
    if (call.phase === 'subtask') {
      return call.prompt.includes('Files to change: src/cart.js') ? `CART_DONE\n\n${cart(call)}` : `TOTAL_DONE\n\n${total(call)}`;
    }
    return undefined;
  };
}

describe('the plan', () => {
  it('says who can suggest changes, and only when they are on', async () => {
    const t = await bootChanges();
    t.limit('grok', { changes: false });
    t.h.script = script(undefined, [part('s1', 'claude', ['src/cart.js']), part('s2', 'grok')]);
    const run = await t.start(t.conversation().id, 'collaborate');
    await t.finish(run.id);
    const [plan] = t.of('plan');
    expect(plan!.system).toContain("- claude: can read the project's files and suggest changes to them");
    expect(plan!.system).toContain("- grok: can read the project's files, but cannot change any file");
    expect(plan!.system).toContain('give each of them to exactly one subtask');
    expect(plan!.system).toContain('"files":["src/cart.js"]');
    expect(plan!.system).not.toMatch(/@@/);

    const plain = await t.start(t.conversation({ changeFiles: false }).id, 'collaborate');
    await t.finish(plain.id);
    expect(t.of('plan')[1]!.system).not.toMatch(/suggest changes|"files"/);
    // A plan that names files all the same changes nothing without the switch.
    expect(t.server.repo.getRun(plain.id)!.planJson).not.toContain('"files"');
  });

  it('gives a part with files to an agent that may change them', async () => {
    const t = await bootChanges();
    t.limit('grok', { changes: false });
    const thread = t.conversation();
    t.h.script = script();
    const run = await t.start(thread.id, 'collaborate');
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.notices(run.id).join()).toMatch(/Grok cannot change files here, so \w+ does "Part s2" instead\./);
    const items = t.server.repo.listWorkItemsByRun(run.id);
    expect(items.map((item) => item.owner)).not.toContain('grok');
    expect(t.service.textOf(thread.id, 'src/total.js')).toContain('total = 1');
  });

  it.each([
    ['src/cart.js', 'grok'],
    [null, 'claude'],
  ])('that the owner gives to one agent goes to one that may change files, if it is about %s', async (file, agent) => {
    const t = await bootChanges();
    for (const id of ['claude', 'codex', 'antigravity'] as const) t.limit(id, { changes: false });
    const thread = t.conversation({ planCheck: 'always' });
    const files = file ? [file] : [];
    t.h.script = (call) => {
      if (call.phase === 'direct') return file ? `SOLO\n\n${cart(call)}` : 'SOLO';
      return script(undefined, [part('s1', 'grok', files), part('s2', 'claude')])(call);
    };
    const run = await t.start(thread.id, 'collaborate');
    await t.waitFor(() => t.server.engine.getPlanWaiting(thread.id), 'the plan');
    await t.server.engine.decidePlan(run.id, { action: 'solo' });
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.of('direct').map((call) => call.agent)).toEqual([agent]);
    expect([...t.service.waiting(thread.id).keys()]).toEqual(files);
  });

  it('gives a failed part with files to a stand-in that may change them', async () => {
    const t = await bootChanges();
    t.limit('antigravity', { changes: false });
    const thread = t.conversation();
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'grok';
    t.h.script = script(undefined, [...TWO, part('s3', 'antigravity')]);
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);
    expect(t.server.repo.listWorkItemsByRun(run.id)[1]).toMatchObject({ owner: 'claude', status: 'completed' });
    expect(t.service.textOf(thread.id, 'src/total.js')).toContain('total = 1');
  });

  it('does not keep the copy while it waits for the owner', async () => {
    const t = await bootChanges();
    const thread = t.conversation({ planCheck: 'always' });
    const copies: number[] = [];
    t.listen(thread.id, (type) => {
      if (type === 'team.plan.waiting') copies.push(t.service.openCopies);
    });
    t.h.script = script();
    const run = await t.start(thread.id, 'collaborate');
    await t.waitFor(() => t.server.engine.getPlanWaiting(thread.id), 'the plan');
    expect(copies).toEqual([0]);
    await t.server.engine.decidePlan(run.id, { action: 'approve' });
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.service.log.filter((entry) => !entry.startsWith('commit'))).toEqual(['open', 'close', 'open', 'close']);
    expect(t.service.waiting(thread.id).size).toBe(2);
  });
});

describe('the parts', () => {
  it('share one copy, and a part that builds on another finds its changes', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script(
      (call) =>
        call.phase === 'subtask' && call.agent === 'grok' ? `NEXT_DONE\n\n${cart(call, '[1]', '[1, 2]')}` : undefined,
      [part('s1', 'claude', ['src/cart.js']), part('s2', 'grok', ['src/cart.js'], { dependsOn: ['s1'] })],
    );
    const run = await t.start(thread.id, 'collaborate');
    expect((await t.finish(run.id)).status).toBe('completed');
    const second = t.of('subtask', 'grok')[0]!;
    expect(second.prompt).toContain('differences in src/cart.js, changed by Claude');
    expect(second.system).toContain('Change only the files that belong to your subtask');
    // Nothing asks it to call its suggestions changes that were made.
    expect(second.system).toContain('say in a few plain sentences what you suggest');
    expect(second.system).not.toContain('what you changed');
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[1, 2]');
    expect(t.service.log.filter((entry) => entry === 'open')).toHaveLength(1);
    expect(t.service.log.at(-1)).toBe('close');
  });

  it('are said to have changed nothing where their blocks do not fit', async () => {
    const t = await bootChanges();
    const wrong = (call: Call) => change(call, 'src/cart.js', 'NOT IN THE FILE', 'x');
    // So the first text of the part stays.
    t.h.fail = ({ phase }) => phase === 'revision';
    t.h.script = script(
      (call) => {
        if (call.phase === 'subtask' && call.agent === 'claude') return `CART_DONE\n\n${wrong(call)}`;
        return call.phase === 'review' && call.agent === 'grok'
          ? review({ files: [{ path: 'src/cart.js', problem: 'It is as it was.' }] })
          : undefined;
      },
      [part('s1', 'claude', ['src/cart.js']), part('s2', 'grok', ['src/total.js'], { dependsOn: ['s1'] })],
    );
    const run = await t.start(t.conversation().id, 'collaborate');
    await t.finish(run.id);
    const note = 'The changes of this answer to these files did not fit, so the files do not have them: src/cart.js';
    const told = [t.of('subtask', 'grok'), t.of('review'), t.of('revision', 'claude'), t.of('converge')];
    for (const calls of told) expect(calls[0]!.prompt.split(note)).toHaveLength(2);
    // The part that fits says nothing of the kind, and the owner reads it below the answer.
    expect(t.of('converge')[0]!.prompt).toMatch(/CART_DONE[^]*did not fit[^]*TOTAL_DONE/);
    expect(t.answers(run.id).map((m) => m.content).join()).not.toContain('did not fit');

    const old = t.messages(run.id, 'team_review').find((m) => m.agentId === 'grok')!;
    await t.retry(old.id);
    expect(t.of('review', 'grok')[1]!.prompt).toContain(note);
  });

  it('may end with notes and have no words but blocks', async () => {
    const t = await bootChanges();
    t.h.script = script((call) =>
      call.phase === 'subtask' && call.agent === 'claude'
        ? `${cart(call)}\n\n${section('', { decisions: ['DECIDED'] }).trim()}`
        : undefined,
    );
    const run = await t.start(t.conversation().id, 'collaborate');
    expect((await t.finish(run.id)).status).toBe('completed');
    const message = t.messages(run.id, 'subtask').find((m) => m.agentId === 'claude')!;
    expect(message.content).toBe('Changed src/cart.js.');
    expect(message.parsedVerdictJson).toContain('DECIDED');
  });

  it('are not asked a second time when the tag of these notes is missing', async () => {
    const t = await bootChanges();
    t.h.script = script((call) =>
      call.phase === 'subtask' && call.agent === 'claude'
        ? `${cart(call)}\n\n\`\`\`json\n{"decisions":["DECIDED"],"assumptions":["One cart."]}\n\`\`\``
        : undefined,
    );
    const run = await t.start(t.conversation().id, 'collaborate');
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.of('subtask')).toHaveLength(2);
    const message = t.messages(run.id, 'subtask').find((m) => m.agentId === 'claude')!;
    expect(message.content).toBe('Changed src/cart.js.');
    expect(message.parsedVerdictJson).toContain('DECIDED');
  });

  it.each([
    ['only writes words', () => 'It is right as it is.', true],
    ['changes another file', (call: Call) => `Done.\n\n${change(call, 'README.md', '# Shop', '# Shop!')}`, true],
    ['writes the change again', (call: Call) => `Done.\n\n${cart(call)}`, false],
  ])('keep the note about a file that did not fit when their revision %s', async (_name, revise, noted) => {
    const t = await bootChanges();
    t.h.script = script((call) => {
      if (call.phase === 'subtask' && call.agent === 'claude') {
        return `CART_DONE\n\n${change(call, 'src/cart.js', 'NOT IN THE FILE', 'x')}`;
      }
      if (call.phase === 'review' && call.agent === 'grok') {
        return review({ files: [{ path: 'src/cart.js', problem: 'It is as it was.' }] });
      }
      return call.phase === 'revision' ? revise(call) : undefined;
    });
    const run = await t.start(t.conversation().id, 'collaborate');
    await t.finish(run.id);
    expect(t.of('revision')).toHaveLength(1);
    const note = /did not fit, so the files do not have them: src\/cart\.js/;
    expect(note.test(t.of('converge')[0]!.prompt)).toBe(noted);

    // The same when the final answer is written again from what is stored.
    await t.retry(t.messages(run.id, 'team_converge')[0]!.id);
    expect(note.test(t.of('converge').at(-1)!.prompt)).toBe(noted);
  });

  it.each([
    ['only writes words', () => 'It is right as it is.', true],
    ['writes one change that fits', (call: Call) => `Done.\n\n${cart(call)}`, false],
  ])('say that nothing was kept when it was too much at once, unless their revision %s', async (_name, revise, noted) => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script((call) => {
      if (call.phase === 'subtask' && call.agent === 'claude') {
        const files = Array.from({ length: CHANGE_LIMITS.blocks + 1 }, (_, i) => newFile(call, `many/${i}.txt`, 'x'));
        return `CART_DONE\n\n${files.join('\n')}`;
      }
      if (call.phase === 'review' && call.agent === 'grok') return review({ criticalGap: true, gaps: ['s1: not there'] });
      return call.phase === 'revision' ? revise(call) : undefined;
    });
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);
    const note = 'None of the file changes of this answer were kept, so the files do not have them.';
    const [revision] = t.of('revision', 'claude');
    expect(revision!.prompt).toMatch(/CART_DONE\n\nNone of the file changes of this answer were kept/);
    expect(revision!.system).toContain('or not to have been kept');
    expect(t.of('review')[0]!.prompt).toContain(note);
    expect(t.of('converge')[0]!.prompt.includes(note)).toBe(noted);
    expect(t.answers(run.id).map((m) => m.content).join()).not.toContain(note);

    // The same when the final answer is written again from what is stored.
    await t.retry(t.messages(run.id, 'team_converge')[0]!.id);
    expect(t.of('converge').at(-1)!.prompt.includes(note)).toBe(noted);
  });

  it('say what is still in the files when the changes of a revision were too much at once', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script((call) => {
      if (call.phase === 'review' && call.agent === 'grok') return review({ criticalGap: true, gaps: ['s1: not there'] });
      if (call.phase !== 'revision') return undefined;
      const files = Array.from({ length: CHANGE_LIMITS.blocks + 1 }, (_, i) => newFile(call, `many/${i}.txt`, 'x'));
      return `CART_AND_MORE\n\n${files.join('\n')}`;
    });
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);
    expect([...t.service.waiting(thread.id).keys()].sort()).toEqual(['src/cart.js', 'src/total.js']);
    const said = /CART_AND_MORE\n\nNone of the file changes .* do not have them\. They still have what .* changed: src\/cart\.js\n/;
    expect(t.of('converge')[0]!.prompt).toMatch(said);
    await t.retry(t.messages(run.id, 'team_converge')[0]!.id);
    expect(t.of('converge').at(-1)!.prompt).toMatch(said);
  });

  it('are the only ones that write, next to a revision', async () => {
    const t = await bootChanges();
    t.h.script = script((call) =>
      call.phase === 'review' ? review({ criticalGap: true, gaps: ['s1: too short'] }) : undefined,
    );
    const run = await t.start(t.conversation().id, 'collaborate', { selectedAgents: AGENTS });
    await t.finish(run.id);
    const writes = new Set(t.calls.filter((call) => /@@/.test(call.system)).map((call) => call.phase));
    expect([...writes].sort()).toEqual(['revision', 'subtask']);
  });

  it('keep their changes when the run is stopped', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script(undefined, [TWO[0]!, { ...TWO[1]!, dependsOn: ['s1'] }]);
    t.h.before = ({ phase, agent }) =>
      phase === 'subtask' && agent === 'grok' ? new Promise<void>(() => {}) : undefined;
    const run = await t.start(thread.id, 'collaborate');
    await t.waitFor(() => t.of('subtask', 'grok')[0], 'the second part');
    await t.server.engine.stopRun(run.id);
    expect(t.server.repo.getRun(run.id)!.status).toBe('aborted');
    expect([...t.service.waiting(thread.id).keys()]).toEqual(['src/cart.js']);
    expect(t.service.openCopies).toBe(0);
  });

  it('can go to an agent that joins the team, which may then change files too', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script();
    t.h.before = ({ phase, agent }) =>
      phase === 'subtask' && agent === 'grok' ? new Promise<void>(() => {}) : undefined;
    const run = await t.start(thread.id, 'collaborate');
    await t.waitFor(() => t.of('subtask', 'grok')[0], 'the second part');
    const item = t.server.repo.listWorkItemsByRun(run.id)[1]!;
    await t.server.engine.assignWorkItem(run.id, item.id, 'codex');
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    expect(t.of('subtask', 'codex')[0]!.system).toMatch(/@@/);
    const by = t.service.waiting(thread.id).get('src/total.js')!.by.map(({ agent }) => agent);
    expect(by).toEqual(['codex']);
    expect(t.service.openCopies).toBe(0);
  });

  it('can be written again after the end', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script();
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);
    t.h.script = (call) => (call.phase === 'subtask' ? `AGAIN\n\n${cart(call, '[1]', '[3]')}` : undefined);
    const first = t.messages(run.id, 'subtask').find((m) => m.agentId === 'claude')!;
    const { message } = await t.retry(first.id);
    expect(message).toMatchObject({ status: 'completed', content: 'AGAIN' });
    const again = t.of('subtask', 'claude').at(-1)!.prompt;
    expect(again).toContain('Files to change: src/cart.js');
    expect(again).toContain('from your earlier answer to this same request');
    for (const call of t.calls.slice(0, -1)) expect(call.prompt).not.toContain('from your earlier answer');
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[3]');
    await t.server.engine.waitForIdle();
    expect(t.service.openCopies).toBe(0);
  });

  it('of a plan for one agent are done by that agent', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = (call) => {
      if (call.phase === 'plan') return planOf([], { execution: 'solo', soloAgent: 'claude' });
      return call.phase === 'direct' ? `SOLO\n\n${cart(call)}` : undefined;
    };
    const run = await t.start(thread.id, 'collaborate');
    expect((await t.finish(run.id)).status).toMatch(/^completed/);
    expect(t.service.waiting(thread.id).size).toBeGreaterThan(0);
  });
});

describe('the reviews', () => {
  const PROBLEM = { path: './src/cart.js', problem: 'PROBLEM_TEXT' };

  it('get the differences, and what they find goes to the files and back to the part', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script((call) => {
      if (call.phase === 'review' && call.agent === 'grok') return review({ files: [PROBLEM] });
      return call.phase === 'revision' ? `BETTER\n\n${cart(call, '[1]', '[7]')}` : undefined;
    });
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);

    const grok = t.of('review', 'grok')[0]!;
    expect(grok.system).toContain('"solvedFiles"');
    expect(grok.prompt).toContain('differences in src/cart.js, changed by Claude');
    // What others changed comes first.
    expect(grok.prompt.indexOf('differences in src/cart.js')).toBeLessThan(
      grok.prompt.indexOf('differences in src/total.js'),
    );
    const check = t.service.checks.find(({ agent }) => agent === 'grok')!;
    expect(check.found).toEqual([{ path: 'src/cart.js', problem: 'PROBLEM_TEXT' }]);
    expect(check.whole.map(({ path }) => path).sort()).toEqual(['src/cart.js', 'src/total.js']);

    // Only the part that owns the file is revised, without a critical gap.
    const revisions = t.of('revision');
    expect(revisions.map(({ agent }) => agent)).toEqual(['claude']);
    expect(revisions[0]!.system).toContain('Write blocks only for what still has to change');
    expect(revisions[0]!.system).toContain('except where your draft is said not to have fitted');
    expect(revisions[0]!.system).toContain('A file that you wrote new is then there too: use CHANGE for it, not NEW');
    expect(revisions[0]!.prompt).toContain('PROBLEM_TEXT');
    expect(t.service.textOf(thread.id, 'src/cart.js')).toContain('[7]');
    // The change does not solve the problem by itself.
    expect(t.service.waiting(thread.id).get('src/cart.js')!.findings).toHaveLength(1);
    expect(t.of('converge')[0]!.prompt).toContain('PROBLEM_TEXT');
    expect(t.of('converge')[0]!.system).toContain('never say that something is changed, saved, or tested');
    expect(t.of('converge')[0]!.system).toContain('the folder of the user is still as it was');
  });

  /** The files after a run in which Grok, who read the change of Claude in full, wrote this review. */
  const reviewed = async (body: Record<string, unknown>, before?: Record<string, unknown>) => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script((call) => {
      if (call.phase !== 'review' || call.agent !== 'grok') return undefined;
      return review(before && t.of('review', 'grok').length === 1 ? before : body);
    });
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);
    const cartNow = () =>
      t.server.changes.list(thread.id)[0]!.files.find((file) => file.path === 'src/cart.js')!;
    return { t, run, cartNow };
  };

  it.each([
    'src/cart.js:1',
    'src/cart.js (line 1)',
    '`src/cart.js`, lines 1-2',
    'cart.js',
    'cart.js:1:4',
    '/src/cart.js',
    'Corner shop/src/cart.js',
    'src/Cart.js',
  ])('find the file that is written as %s', async (path) => {
    const { t, cartNow } = await reviewed({ files: [{ path, problem: 'PROBLEM_TEXT' }] });
    expect(cartNow()).toMatchObject({
      checkedBy: [],
      findings: [{ agent: 'grok', problem: 'PROBLEM_TEXT', state: 'open' }],
    });
    expect(t.of('revision').map(({ agent }) => agent)).toEqual(['claude']);
  });

  it.each([
    ['a problem in an unknown file', { files: [{ path: 'src/basket.js', problem: 'P' }] }],
    ['a problem in a file that nobody changed', { files: [{ path: 'README.md:1', problem: 'It names a cart that is gone.' }] }],
    ['one problem for two files', { files: [{ path: 'src/cart.js, src/total.js', problem: 'P' }] }],
    ['a problem without a file', { files: [{ problem: 'The cart is never empty.' }] }],
    ['a critical gap', { criticalGap: true }],
    ['a gap', { gaps: ['s1: the cart is never empty'] }],
    ['a patch', { patchedSections: [{ section: 's1', patch: 'Let the cart be empty.' }] }],
    ['a gap that names it', { gaps: ['s1: src/cart.js is never empty'] }],
    ['a patch that names it', { patchedSections: [{ section: 's1', patch: 'In cart.js, let it be empty.' }] }],
    ['a gap in another file and one in no file', { gaps: ['s2: src/total.js counts twice', 's1: the cart is never empty'] }],
  ])('do not call a file good next to %s', async (_name, body) => {
    const { cartNow } = await reviewed(body);
    expect(cartNow().checkedBy).toEqual([]);
  });

  it('do not call a file good when a gap names it next to another one, also without a dot in its name', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script((call) => {
      if (call.phase === 'subtask' && call.agent === 'claude') return `CART_DONE\n\n${cart(call)}\n${newFile(call, 'Dockerfile', 'FROM node')}`;
      if (call.phase !== 'review' || call.agent !== 'grok') return undefined;
      return review({ gaps: ['s1: The Dockerfile starts src/total.js before it is built.'] });
    });
    await t.finish((await t.start(thread.id, 'collaborate')).id);
    const checked = t.server.changes.list(thread.id)[0]!.files.filter((file) => file.checkedBy.includes('grok'));
    expect(checked.map((file) => file.path)).toEqual(['src/cart.js']);
  });

  it('call a file good when nothing was found', async () => {
    expect((await reviewed({})).cartNow().checkedBy).toEqual(['grok']);
  });

  it('call a file good when everything that was found names other files', async () => {
    const { cartNow } = await reviewed({
      criticalGap: true,
      gaps: ['s2: src/total.js counts the tax twice.'],
      patchedSections: [{ section: 's2', patch: 'In total.js, count it once.' }],
      files: [{ path: 'src/total.js', problem: 'The tax is counted twice.' }],
    });
    expect(cartNow()).toMatchObject({ checkedBy: ['grok'], findings: [] });
  });

  it('no longer call a file good when the same agent finds something the second time', async () => {
    const { t, run, cartNow } = await reviewed({ gaps: ['The cart is never empty.'] }, {});
    expect(cartNow().checkedBy).toEqual(['grok']);
    await t.retry(t.messages(run.id, 'team_review').find((m) => m.agentId === 'grok')!.id);
    await t.server.engine.waitForIdle();
    expect(cartNow().checkedBy).toEqual([]);
  });

  it('can say later that a problem is solved', async () => {
    const t = await bootChanges();
    const thread = t.conversation();
    t.h.script = script((call) => {
      if (call.phase === 'revision') return `BETTER\n\n${cart(call, '[1]', '[7]')}`;
      if (call.phase !== 'review' || call.agent !== 'grok') return undefined;
      return t.of('review', 'grok').length === 1 ? review({ files: [PROBLEM] }) : review({ solvedFiles: ['src/cart.js'] });
    });
    const run = await t.start(thread.id, 'collaborate');
    await t.finish(run.id);
    expect(t.service.waiting(thread.id).get('src/cart.js')!.findings).toHaveLength(1);
    const old = t.messages(run.id, 'team_review').find((m) => m.agentId === 'grok')!;
    expect((await t.retry(old.id)).message!.status).toBe('completed');
    expect(t.of('review', 'grok')[1]!.prompt).toContain('PROBLEM_TEXT');
    await t.server.engine.waitForIdle();
    expect(t.service.waiting(thread.id).get('src/cart.js')!.findings).toMatchObject([
      { agent: 'grok', problem: 'PROBLEM_TEXT', solvedBy: 'grok' },
    ]);
  });

  it('do not send a part back whose agent may not change files any more', async () => {
    const t = await bootChanges();
    t.h.script = script((call) => {
      if (call.phase !== 'review') return undefined;
      t.limit('claude', { changes: false });
      return review({ files: [PROBLEM] });
    });
    const run = await t.start(t.conversation().id, 'collaborate');
    await t.finish(run.id);
    expect(t.of('revision')).toHaveLength(0);
  });

  it('say nothing about files when none were changed', async () => {
    const t = await bootChanges();
    t.h.script = ({ phase }) => (phase === 'plan' ? planOf([part('s1', 'claude'), part('s2', 'grok')]) : undefined);
    const run = await t.start(t.conversation().id, 'collaborate');
    await t.finish(run.id);
    for (const call of [...t.of('review'), ...t.of('converge')]) {
      expect(call.system).not.toMatch(/solvedFiles|suggested changes to files/);
    }
  });
});

it('keeps the texts of files out of everything that is stored or announced', async () => {
  const t = await bootChanges();
  const thread = t.conversation();
  t.withoutTools('grok');
  t.h.script = script((call) => {
    if (call.phase === 'review') return review({ files: [{ path: 'src/cart.js', problem: 'Says one item.' }] });
    if (call.phase === 'subtask' && call.agent === 'claude') {
      return `CART_DONE\n\n${newFile(call, 'src/new.js', 'NEW_FILE_TEXT')}`;
    }
    return undefined;
  });
  const run = await t.start(thread.id, 'collaborate');
  await t.finish(run.id);
  expect(t.of('subtask', 'grok')[0]!.prompt).toContain('CART_TEXT');
  expect(t.service.textOf(thread.id, 'src/new.js')).toContain('NEW_FILE_TEXT');
  expect(t.shown(thread.id)).not.toMatch(/@@|CART_TEXT|TOTAL_TEXT|README_TEXT|NEW_FILE_TEXT/);
  expect(t.shown(thread.id)).not.toContain(t.root);
});

it('keeps the texts of files out of the log, also when they cannot be saved', async () => {
  const lines: string[] = [];
  const write = (chunk: unknown): boolean => lines.push(String(chunk)) > 0;
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation(write),
    vi.spyOn(process.stderr, 'write').mockImplementation(write),
  ];
  try {
    const t = await bootChanges({ env: { LOG_LEVEL: 'debug' } });
    const thread = t.conversation();
    t.withoutTools('grok');
    t.service.beforeCommit = () => {
      throw new Error('Could not write NEW_FILE_TEXT');
    };
    t.h.script = script((call) =>
      call.phase === 'subtask' && call.agent === 'claude'
        ? `CART_DONE\n\n${newFile(call, 'src/new.js', 'NEW_FILE_TEXT')}`
        : undefined,
    );
    const run = await t.start(thread.id, 'collaborate');
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.shown(thread.id)).not.toContain('NEW_FILE_TEXT');
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const log = lines.join('');
  expect(log).toContain('file_changes_failed');
  expect(log).not.toMatch(/CART_TEXT|TOTAL_TEXT|README_TEXT|NEW_FILE_TEXT/);
});
