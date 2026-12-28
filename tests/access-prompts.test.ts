import { afterEach, describe, expect, it } from 'vitest';
import { namesLink, ToolLog, withFolderNote } from '../src/server/adapters/tool-use.js';
import {
  buildTeamConvergeSystemPrompt,
  buildTeamPlanSystemPrompt,
  buildTeamReviewSystemPrompt,
} from '../src/server/orchestrator/prompts.js';
import { citeAnswer, withoutFolderPath } from '../src/server/orchestrator/turn-sources.js';
import type { ProviderId, TeamPlan } from '../src/shared/types.js';
import { bootEngine, closeAll, fenced, teamPlan } from './engine-harness.js';

afterEach(closeAll);

const PARTICIPANTS: ProviderId[] = ['claude', 'grok', 'antigravity'];

describe('the lead knows what its team can use', () => {
  const plan = (access?: Parameters<typeof buildTeamPlanSystemPrompt>[0]['access']) =>
    buildTeamPlanSystemPrompt({ lead: 'claude', participants: PARTICIPANTS, nonce: 'n1', access });

  it('names what each participant can and cannot do', () => {
    const text = plan({
      claude: { web: true, files: true, changes: false },
      grok: { web: true, files: false, changes: false },
      antigravity: { web: false, files: false, changes: false },
    });
    expect(text).toContain("- claude: can search the web and read the project's files");
    expect(text).toContain('- grok: can search the web\n');
    expect(text).toContain('- antigravity: cannot search the web or read files');
    expect(text).toMatch(/only to a participant that can use them/i);
    expect(text).toMatch(/paths in the plan relative to the project folder/i);
    // The format of the trailer stays the last thing the lead reads.
    expect(text).toMatch(/```$/);
  });

  it('leaves this out when everyone can only chat', () => {
    const none = { web: false, files: false, changes: false };
    expect(plan({ claude: none, grok: none, antigravity: none })).toBe(plan());
    expect(plan()).not.toMatch(/can use in this run/i);
  });

  it('gets the real limits of the run', async () => {
    const t = await bootEngine();
    t.server.repo.setAccessLimit('grok', { web: true, files: false, changes: false });
    const run = await t.start(t.openThread().id, 'collaborate');
    await t.finish(run.id);
    const { system } = t.of('plan')[0]!;
    expect(system).toContain("- claude: can search the web and read the project's files");
    expect(system).toContain('- grok: can search the web\n');
    expect(system).toContain('- antigravity: cannot search the web or read files');
  });
});

describe('teammates who judge the work know what its author could use', () => {
  it('and are told not to call a missing tool an error', async () => {
    const t = await bootEngine();
    t.server.repo.setAccessLimit('grok', { web: false, files: false, changes: false });
    const run = await t.finish((await t.start(t.openThread().id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    for (const phase of ['review', 'converge'] as const) {
      expect(t.of(phase).length, phase).toBeGreaterThan(0);
      for (const { system } of t.of(phase)) {
        expect(system, phase).toContain('- grok: cannot search the web or read files');
        expect(system, phase).toMatch(/do not call its remark an error/i);
        expect(system, phase).toContain("- claude: can search the web and read the project's files");
      }
    }
  });

  it('and read nothing about it when everyone can only chat', () => {
    const none = { web: false, files: false, changes: false };
    const access = { claude: none, grok: none, antigravity: none };
    expect(buildTeamReviewSystemPrompt({ nonce: 'n1', agentId: 'grok', authors: PARTICIPANTS, access })).toBe(
      buildTeamReviewSystemPrompt({ nonce: 'n1', agentId: 'grok' }),
    );
    expect(buildTeamConvergeSystemPrompt({ nonce: 'n1', participants: PARTICIPANTS, access })).toBe(
      buildTeamConvergeSystemPrompt({ nonce: 'n1', participants: PARTICIPANTS }),
    );
  });
});

describe('the full path of the project folder', () => {
  it('becomes relative, and the folder is called by its name', () => {
    const clean = (text: string) => withoutFolderPath(text, '/work/my.shop', 'Corner shop');
    expect(clean('See /work/my.shop/src/cart.js:9 and `/work/my.shop/.env.example`.')).toBe(
      'See src/cart.js:9 and `.env.example`.',
    );
    expect(clean('Folder: /work/my.shop. Read "/work/my.shop/".')).toBe('Folder: Corner shop. Read "Corner shop/".');
    expect(clean('/work/myXshop/a.js')).toBe('/work/myXshop/a.js');
    expect(withoutFolderPath('/work/my.shop/a.js', null, null)).toBe('/work/my.shop/a.js');
  });

  it('is not in the plan, the parts, the answer or the prompts of teammates', async () => {
    const t = await bootEngine();
    const base = teamPlan();
    const plan: TeamPlan = {
      ...base,
      subtasks: base.subtasks.map((s) => ({
        ...s,
        instructions: `Project folder: ${t.projectDir}. Read ${t.projectDir}/src/cart.js.`,
      })),
    };
    t.h.script = ({ phase, agent }) => {
      if (phase === 'plan') return fenced(`I read ${t.projectDir}/README.md.`, 'ai-collab-plan', plan);
      // Antigravity has no files here, so it never learns the path.
      return phase === 'subtask' && agent !== 'antigravity' ? `The bug is in ${t.projectDir}/src/cart.js.` : undefined;
    };
    const run = await t.finish((await t.start(t.openThread().id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    expect(JSON.parse(run.planJson!).subtasks[0].instructions).toBe('Project folder: Corner shop. Read src/cart.js.');
    expect(t.messages(run.id, 'subtask')[0]!.content).toBe('The bug is in src/cart.js.');
    expect(JSON.stringify([run, t.messages(run.id), t.server.repo.listWorkItemsByRun(run.id)])).not.toContain(
      t.projectDir,
    );
    for (const call of t.calls) expect(call.prompt, call.phase).not.toContain(t.projectDir);
  });

  it('is only for the tools, and closed files do not count as missing', () => {
    const note = withFolderNote('BASE', { web: false, projectDir: '/work/shop', changes: false });
    expect(note).toContain('The project folder is /work/shop.');
    expect(note).toMatch(/in everything you write use paths inside the folder/i);
    expect(note).toMatch(/nothing else.*can be opened.*under Access/i);
    expect(note).toMatch(/\.env\.example.*never say that such a file does not exist/i);
  });
});

describe('the sources of an answer', () => {
  it('are pages it names, not pages whose address only starts the same', () => {
    const text = 'See [dates](https://example.org/nodejs) and https://example.org/docs/.';
    expect(namesLink(text, 'https://example.org/nodejs')).toBe(true);
    expect(namesLink(text, 'https://example.org/nodejs/')).toBe(true);
    expect(namesLink(text, 'https://example.org/docs')).toBe(true);
    expect(namesLink(text, 'https://example.org/node')).toBe(false);
    expect(namesLink(text, 'https://example.org')).toBe(false);

    const log = new ToolLog('Grok', { web: true, projectDir: null, changes: false });
    for (const page of ['node', 'nodejs', 'other']) log.apply({ type: 'source', url: `https://example.org/${page}` });
    expect(log.citations(text)).toEqual([{ type: 'citation', citation: { url: 'https://example.org/nodejs' } }]);
  });

  it('are listed once when two agents wrote the address with and without a last slash', () => {
    const given = [{ url: 'https://example.org/docs' }, { url: 'https://example.org/docs/', title: 'Docs' }];
    expect(citeAnswer('See https://example.org/docs/.', [], given)).toEqual([given[1]]);
  });
});
