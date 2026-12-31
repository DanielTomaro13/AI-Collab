import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { ProviderId } from '../src/shared/types.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, type MachineEngine } from './machines-engine.js';

/** What `npm run dev:mock` does with a workspace: all of it, without any real agent. */

afterEach(closeAll);

async function boot() {
  const t = await bootMachines();
  for (const agent of ['claude', 'grok'] as const) (t.server.adapters.getAdapter(agent) as MockProviderAdapter).setFaultOptions({ customResponse: null });
  return t;
}
const ask = async (t: MachineEngine, thread: string, content: string, agent: ProviderId = 'claude') =>
  t.finish((await t.start(thread, 'parallel', { selectedAgents: [agent], content })).id);
const answer = (t: MachineEngine, run: { id: string }): string => t.messages(run.id, 'reply')[0]!.content;

describe('a stand-in in a workspace', () => {
  it('makes something, finds its own mistake, and another one tries it out', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    const first = await ask(t, thread, 'Make a price list for my bakery.');
    expect(answer(t, first)).toMatch(/^The price list is finished\./);
    expect(t.steps(thread).map(({ tool, state, exitCode }) => [tool, state, exitCode])).toEqual([
      ['workspace_run', 'done', 0], ['workspace_write', 'done', null], ['workspace_run', 'failed', 1], ['workspace_change', 'done', null], ['workspace_run', 'done', 0],
    ]);
    expect(t.steps(thread)[2]!.tail).toContain('Part 3 of 3');
    expect(t.made(first.id).map(({ name, isHere }) => [name, isHere])).toEqual([['price-list.csv', true], ['price-list.html', true]]);
    const second = await ask(t, thread, '@grok Try out what Claude made in the workspace. Run it, look for mistakes, say what you found.');
    expect(second.selectedAgents).toEqual(['grok']);
    expect(answer(t, second)).toMatch(/^I ran it, and it works/);
    expect(t.made(second.id)).toEqual([]);
    expect(answer(t, await ask(t, thread, 'What do you think of it?'))).not.toContain('price list is finished');
  }, 20_000);

  it('takes long, and makes something too large, when it is asked to', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    const slow = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: 'Do something slow.' });
    await t.waitFor(() => t.steps(thread)[1]?.tool === 'workspace_job', 'the wait');
    await t.api(`/api/runs/${slow.id}/stop`, 'POST', {});
    expect(await t.finish(slow.id)).toMatchObject({ status: 'aborted' });
    const large = await ask(t, thread, 'I need a large file.');
    expect(t.made(large.id)).toMatchObject([{ name: 'film.mov', isHere: false }]);
    expect(fs.statSync(t.at(thread, 'results', 'film.mov')).size).toBe(27_000_000);
  }, 20_000);

  it('changes something in a project that is there, and runs its tests', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    expect(answer(t, await ask(t, thread, 'Say the currency in the project.'))).toBe('There is no project in the workspace.');
    const readme = () => fs.readFileSync(t.at(thread, 'shop', 'README.md'), 'utf8');
    fs.mkdirSync(t.at(thread, 'shop'));
    fs.writeFileSync(t.at(thread, 'shop', 'package.json'), JSON.stringify({ name: 'shop', private: true, scripts: { test: 'node -e 0' } }));
    expect(answer(t, await ask(t, thread, 'Say the currency in the project.'))).toBe('I wrote in **README.md** that the prices are in euros. The tests passed.');
    expect(readme()).toBe('# About this project\n\nThe prices are in euros.\n');
    fs.writeFileSync(t.at(thread, 'shop', 'README.md'), '# Shop\nBread and rolls\n');
    fs.writeFileSync(t.at(thread, 'shop', 'package.json'), JSON.stringify({ name: 'shop', private: true, scripts: { test: 'node -e "process.exit(1)"' } }));
    expect(answer(t, await ask(t, thread, 'Say the currency in the project.'))).toMatch(/The tests did not pass\.$/);
    expect(readme()).toBe('# Shop\n\nThe prices are in euros.\nBread and rolls\n');
  }, 30_000);
});
