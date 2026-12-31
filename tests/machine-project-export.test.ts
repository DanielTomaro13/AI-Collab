import { afterEach, describe, expect, it } from 'vitest';
import type { AnswerProject } from '../src/shared/machines.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, run } from './machines-engine.js';
import { projectStandIn } from './project-in-machine.js';

afterEach(closeAll);

const LINE = /^Project in the workspace: .*$/gm;

describe('a conversation with a project in its workspace, as a file', () => {
  it('says what went in at the first answer, and again only when it is another one', async () => {
    const p = projectStandIn();
    const t = await bootMachines({ machines: { project: p.project } });
    const thread = await t.withMachine();
    const ask = async (content: string): Promise<string> => {
      const { id } = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content });
      await t.finish(id);
      return t.messages(id, 'reply')[0]!.id;
    };
    const file = async (): Promise<string> => (await fetch(`${t.server.baseUrl}/api/threads/${thread}/export`)).text();
    const putIn = (message: string, project: AnswerProject): void =>
      void t.server.repo.db.run('UPDATE machine_answers SET project_json = ? WHERE message_id = ?', JSON.stringify(project), message);

    await ask(run('echo before'));
    expect(await file()).not.toMatch(LINE);

    const { id: shop } = t.server.repo.createProject({ name: 'shop', path: t.projectDir });
    await t.server.machines.project.choose(thread, { project: shop, media: false, suggests: false });
    const answers = [await ask(run('echo first')), await ask(run('echo second'))];
    expect((await file()).match(LINE)).toEqual(['Project in the workspace: a copy of shop, 1 file.']);

    putIn(answers[0]!, { name: 'shop', files: 1_412, notes: ['3 files did not go into the workspace.'] });
    putIn(answers[1]!, { name: 'shop', files: 1_412, notes: [] });
    const text = await file();
    expect(text.match(LINE)).toEqual(['Project in the workspace: a copy of shop, 1,412 files.']);
    // It stands at the answer that had it, before what was done there.
    expect(text.indexOf('Project in the workspace')).toBeGreaterThan(text.indexOf('echo before'));
    expect(text.indexOf('Project in the workspace')).toBeLessThan(text.lastIndexOf('echo first'));

    putIn(answers[1]!, { name: 'blog\n# Not a heading', files: 7, notes: [] });
    const [, second] = (await file()).match(LINE)!;
    expect(second).toBe('Project in the workspace: a copy of blog # Not a heading, 7 files.');
  });
});
