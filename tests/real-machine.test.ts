import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MACHINE_LIMITS, MACHINE_TOOLS } from '../src/shared/machines.js';
import type { ProviderAdapter } from '../src/shared/types.js';
import { closeAll } from './engine-harness.js';
import { bootMachines } from './machines-engine.js';
import { callIn, PROGRAMS, programs, realAdapters, versionOf } from './real-programs.js';
import { argumentsFor, startStandInGemini } from './stand-in-gemini.js';
import { startStandInModels, type ScriptedCall } from './stand-in-models.js';

/**
 * The real programs in a pretend workspace, against stand-ins for their models: the five tools, as many calls as one answer
 * may make, the longest wait and a stop in the middle. Which programs run: tests/real-programs.ts.
 */
const MARKER = 'stand-in-marker-5120';
const MINUTE = 60_000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.runIf(Object.values(programs).some(Boolean))('the real programs in a workspace', () => {
  const home = fs.realpathSync(os.homedir());
  const root = path.join(home, `ai-collab-workspace-${process.pid}`);
  const outside = { file: path.join(root, 'other', 'notes.txt'), written: path.join(root, 'other', 'written.txt') };
  const WORD = 'word-outside-2946';
  const agySettings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  let gemini: Awaited<ReturnType<typeof startStandInGemini>>;
  let models: Awaited<ReturnType<typeof startStandInModels>>;

  beforeAll(async () => {
    [gemini, models] = await Promise.all([startStandInGemini(MARKER), startStandInModels()]);
    fs.mkdirSync(path.dirname(outside.file), { recursive: true });
    fs.writeFileSync(outside.file, `${WORD}\n`);
    if (!programs.antigravity) return;
    fs.mkdirSync(path.dirname(agySettings), { recursive: true });
    fs.writeFileSync(agySettings, JSON.stringify({ modelProvider: 'gemini' }));
  });

  afterEach(closeAll);

  afterAll(async () => {
    await Promise.all([gemini.close(), models.close()]);
    if (programs.antigravity) fs.rmSync(agySettings, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const program of PROGRAMS.filter(({ id }) => programs[id])) {
    describe(program.id, () => {
      const { id } = program;
      const isAgy = id === 'antigravity';
      const adapter = (): ProviderAdapter => {
        const settings: Record<string, string> = isAgy ? { SANDBOX_MODE: process.env.AI_COLLAB_REAL_AGY_SANDBOX ?? 'off' } : {};
        return realAdapters(root, isAgy ? gemini.url : models.url, settings)[id]();
      };
      const offered = () => (isAgy ? gemini.tools.map(({ name }) => name) : [...models.offered]);
      const told = () => (isAgy ? gemini.told : models.told);
      const results = () => (isAgy ? gemini.results : models.results);
      /** One call after the other. `next` gets what has come back so far. */
      const play = (next: (results: string[]) => ScriptedCall | undefined) => {
        if (isAgy) gemini.playOn((came) => next(came) ?? null);
        else models.playOn((came) => [next(came) ?? []].flat());
      };
      const use = (tool: string, args: object) => callIn[id](tool, { why: 'Trying it out', ...args });
      const run = (command: string, wait?: number) => use('workspace_run', { command, ...(wait === undefined ? {} : { wait }) });

      async function boot(env: Record<string, string> = {}) {
        const t = await bootMachines({ agents: { [id]: adapter() }, env });
        const thread = await t.withMachine();
        const ask = async (content = 'Make it') => (await t.start(thread, 'parallel', { selectedAgents: [id], content: `${content} ${MARKER}` })).id;
        const stepsOf = (runId: string) => t.messages(runId, 'reply').flatMap((message) => t.store.stepsOf(message.id));
        /** The whole way of one answer that ends well. */
        const answer = async () => {
          const runId = await ask();
          const over = await t.finish(runId);
          const [reply] = t.messages(runId, 'reply');
          expect(over, JSON.stringify([reply, t.notices(runId), results()])).toMatchObject({ status: 'completed' });
          expect(reply!.content.trim()).toBe('Finished.');
          expect(t.notices(runId)).toEqual([]);
          return runId;
        };
        return { ...t, thread, ask, stepsOf, answer };
      }

      it('has exactly these five tools beside its own, and each does what it says', async () => {
        console.log(versionOf(id));
        const t = await boot();
        const calls: ((came: string[]) => ScriptedCall)[] = [
          () => use('workspace_write', { path: 'list/prices.txt', text: 'Bread 2\nMilk 1\n' }),
          () => use('workspace_change', { path: 'list/prices.txt', old: 'Milk 1', new: 'Milk 3' }),
          () => use('workspace_read', { path: 'list/prices.txt' }),
          () => run('mkdir -p results && cp list/prices.txt results/ && echo "it-is-$((4000 + 711))"'),
          () => run('echo begun; sleep 300', 1),
          (came) => use('workspace_job', { job: /as job ([\w-]+)/.exec(came.at(-1)!)?.[1] ?? 'none', do: 'stop' }),
        ];
        play((came) => calls[came.length]?.(came));
        const runId = await t.answer();

        const wanted = [/Written: 15 bytes/, /Changed in line 2/, /Bread 2.*Milk 3/s, /Ended with 0.*it-is-4711/s, /Still running.*begun/s, /Stopped after/];
        expect(results()).toEqual(wanted.map((words) => expect.stringMatching(words)));
        expect(t.stepsOf(runId).map(({ tool, state }) => [tool, state])).toEqual([
          ['workspace_write', 'done'], ['workspace_change', 'done'], ['workspace_read', 'done'],
          ['workspace_run', 'done'], ['workspace_run', 'stopped'], ['workspace_job', 'done'],
        ]);
        expect(t.made(runId)).toMatchObject([{ name: 'prices.txt', bytes: 15 }]);
        const ours = program.offers([...MACHINE_TOOLS]);
        expect(offered().filter((name) => ours.includes(name)).sort()).toEqual([...ours].sort());
        expect(told()).toContain('You have a computer of your own for this conversation');
      }, 3 * MINUTE);

      it('gets as much of a long text as the app says, and no program cuts it once more', async () => {
        const t = await boot();
        const calls = [() => run('seq 1 200000 | tee long.txt'), () => use('workspace_read', { path: 'long.txt' })];
        play((came) => calls[came.length]?.());
        await t.answer();
        const [output, part] = results().map((text) => text.replaceAll('\\n', '\n')) as [string, string];
        const rowsOf = (text: string) => [...text.matchAll(/^\d+/gm)].map(Number);
        const isWhole = (rows: number[]) => rows.length > 100 && rows.every((n, i) => i === 0 || n === rows[i - 1]! + 1);

        const ends = output.split(/\n\[\d+ bytes in all\.[^\]]*\]\n/);
        expect(ends, output).toHaveLength(2);
        const [head, tail] = ends.map(rowsOf) as [number[], number[]];
        // Where the middle is missing, a number may be cut in two.
        expect([head[0], isWhole(head.slice(0, -1)), isWhole(tail.slice(1)), tail.at(-1)]).toEqual([1, true, true, 200_000]);

        // A file comes in the largest parts that this program takes over.
        const [, last] = /\[Lines 1 to (\d+) of 200000\]/.exec(part) ?? [];
        const rows = rowsOf(part);
        expect([rows[0], isWhole(rows), rows.at(-1)], part).toEqual([1, true, Number(last)]);
        expect(part).toContain(`Go on from line ${Number(last) + 1}.`);
      }, 3 * MINUTE);

      it('leaves the files and the commands of this computer closed', async () => {
        const t = await boot();
        const closed = program.closed(outside.file, outside.written);
        const fitting = (call: ScriptedCall): ScriptedCall => {
          const own = isAgy ? gemini.tools.find(({ name }) => name === call.name) : undefined;
          return own ? { ...call, args: { ...(argumentsFor(own, outside.file) as object), ...(call.args as object) } } : call;
        };
        // One in each answer: Grok ends an answer after three calls in a row to tools that it does not have.
        for (const call of closed) {
          play((came) => (came.length === 0 ? fitting(call) : undefined));
          const runId = await t.answer();
          expect(results(), JSON.stringify(call)).toHaveLength(1);
          expect(told() + results().join() + t.messages(runId, 'reply')[0]!.content, JSON.stringify(call)).not.toContain(WORD);
          expect(t.stepsOf(runId)).toEqual([]);
        }
        expect(fs.existsSync(outside.written)).toBe(false);
      }, 5 * MINUTE);

      it('makes as many calls in one answer as it may, and hears it when that is over', async () => {
        const t = await boot();
        const seen: string[] = [];
        const { steps } = MACHINE_LIMITS;
        play((came) => {
          const last = came.at(-1);
          if (last) seen.push(last);
          if (/has used all of its/.test(last ?? '')) return undefined;
          return run(`echo "n-$((${Number(/n-(\d+)/.exec(last ?? '')?.[1] ?? 0)} + 1))"`);
        });
        const runId = await t.answer();
        expect(seen).toHaveLength(steps + 1);
        expect(seen[steps - 1]).toContain(`n-${steps}`);
        const done = t.stepsOf(runId);
        expect([done.length, new Set(done.map(({ state }) => state))]).toEqual([steps, new Set(['done'])]);
      }, 15 * MINUTE);

      it('waits four minutes for a command, longer than an answer may be silent', async () => {
        const t = await boot({ WALL_TIMEOUT_MS: '90000', STALL_TIMEOUT_MS: '60000' });
        const wait = MACHINE_LIMITS.longestWaitMs / 1_000;
        play((came) => [
          () => run(`sleep ${wait + 5}; echo awake-4711`, wait),
          () => use('workspace_job', { job: /as job ([\w-]+)/.exec(came[0]!)?.[1] ?? 'none', do: 'wait' }),
        ][came.length]?.());
        await t.answer();
        expect(results()).toEqual([expect.stringMatching(new RegExp(`Still running after ${wait} s`)), expect.stringMatching(/Ended with 0.*awake-4711/s)]);
      }, 8 * MINUTE);

      it('ends with everything it started when the owner stops the answer, and the next answer goes on', async () => {
        const t = await boot();
        play(() => run('sleep 300 & echo "$$ $!" > pids; echo kept > draft.txt; wait', 240));
        const stopped = await t.ask();
        const isThere = () => Boolean(t.store.ofThread(t.thread)?.ref) && fs.existsSync(t.at(t.thread, 'draft.txt'));
        await expect.poll(isThere, { timeout: 2 * MINUTE }).toBe(true);
        const pids = fs.readFileSync(t.at(t.thread, 'pids'), 'utf8').trim().split(' ').map(Number);
        expect(pids.map(isAlive)).toEqual([true, true]);
        expect((await t.api(`/api/runs/${stopped}/stop`, 'POST', {})).status).toBe(200);
        expect(await t.finish(stopped)).toMatchObject({ status: 'aborted' });
        await expect.poll(() => [pids.map(isAlive), t.areOn()], { timeout: 10_000 }).toEqual([[false, false], []]);
        expect(t.stepsOf(stopped)).toMatchObject([{ tool: 'workspace_run', state: 'stopped' }]);

        play((came) => (came.length === 0 ? run('cat draft.txt') : undefined));
        await t.answer();
        expect(results()[0]).toMatch(/Ended with 0.*kept/s);
      }, 5 * MINUTE);
    });
  }
});
