import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bytesInOneAnswer } from '../src/server/connections/results.js';
import { MACHINE_TOOL_DEFS } from '../src/server/machines/tools.js';
import { MACHINE_LIMITS, MACHINE_TOOLS } from '../src/shared/machines.js';
import { PROVIDER_IDS } from '../src/shared/types.js';
import { working } from './machines-working.js';

/** The tools of an AI in its workspace, and what each of the four programs can take over from them. */

type Working = Awaited<ReturnType<typeof working>>;

const use = (t: Working, tool: string, args: object) => t.call({ why: 'Trying it out', ...args }, { tool });
const at = (t: Working, ...names: string[]) => path.join(t.woken.folders.work, ...names);
/** A command that is still running, and what it is called. */
async function goesOn(t: Working, command = 'sleep 60'): Promise<string> {
  const { text } = await use(t, 'workspace_run', { command, wait: 0 });
  return /as job (\w+)\./.exec(text)![1]!;
}

describe('the five tools', () => {
  it('are named and described for a program that has to search for them', () => {
    expect(MACHINE_TOOL_DEFS.map(({ name }) => name)).toEqual(MACHINE_TOOLS);
    for (const { description, schema, looks, name } of MACHINE_TOOL_DEFS) {
      expect(description).toContain('your computer');
      expect(Object.keys(schema.properties as object)).toContain('why');
      expect(looks).toBe(name === 'workspace_read');
    }
  });

  it('write, read and change a file, and the steps name it but do not keep what is in it', async () => {
    const t = await working();
    expect(await use(t, 'workspace_write', { path: 'site/index.html', text: '<h1>Bred</h1>\n<p>3 €</p>\n' })).toEqual({ text: 'Written: 27 bytes.', isError: false });
    expect(await use(t, 'workspace_change', { path: 'site/index.html', old: 'Bred', new: 'Bread' })).toEqual({ text: 'Changed in line 1.', isError: false });
    expect(await use(t, 'workspace_read', { path: 'site/index.html' })).toEqual({ text: '[Lines 1 to 2 of 2]\n<h1>Bread</h1>\n<p>3 €</p>\n', isError: false });
    expect(await use(t, 'workspace_read', { path: at(t, 'site', 'index.html'), from: 2 })).toMatchObject({ text: '[Lines 2 to 2 of 2]\n<p>3 €</p>\n' });
    expect(fs.readFileSync(at(t, 'site', 'index.html'), 'utf8')).toBe('<h1>Bread</h1>\n<p>3 €</p>\n');
    expect(t.steps()).toMatchObject([
      { tool: 'workspace_write', command: 'site/index.html', why: 'Trying it out', state: 'done', tail: '' },
      { tool: 'workspace_change', command: 'site/index.html', state: 'done' },
      { tool: 'workspace_read', command: 'site/index.html', state: 'done' },
      { tool: 'workspace_read', state: 'done' },
    ]);
    expect(JSON.stringify(t.steps())).not.toContain('Bread');
  });

  it('say in words what an AI can do about a no', async () => {
    const t = await working();
    fs.writeFileSync(at(t, 'twice.txt'), 'one\none\n');
    fs.writeFileSync(at(t, 'empty.txt'), '');
    expect(await use(t, 'workspace_change', { path: 'twice.txt', old: 'one', new: 'two' })).toMatchObject({ text: expect.stringMatching(/more than once/), isError: true });
    expect(await use(t, 'workspace_change', { path: 'twice.txt', old: 'three', new: 'two' })).toMatchObject({ text: expect.stringMatching(/not in the file/), isError: true });
    expect(await use(t, 'workspace_read', { path: 'nothing.txt' })).toEqual({ text: 'There is no such file or folder.', isError: true });
    expect(await use(t, 'workspace_read', { path: 'empty.txt' })).toEqual({ text: '[The file is empty.]', isError: false });
    expect(await use(t, 'workspace_read', { path: 'twice.txt', from: 9 })).toEqual({ text: '[The file has only 2 lines.]', isError: false });
    expect(await use(t, 'workspace_write', { path: 'big.txt', text: 'x'.repeat(MACHINE_LIMITS.writeBytes + 1) })).toMatchObject({ text: expect.stringMatching(/500 KB are the most/), isError: true });
    expect(await use(t, 'workspace_run', { command: 'x'.repeat(MACHINE_LIMITS.commandChars + 1) })).toMatchObject({ text: expect.stringMatching(/^Nothing was done\. command: .*workspace_write/), isError: true });
    expect(t.steps().map(({ state }) => state)).toEqual(['failed', 'failed', 'failed', 'done', 'done', 'failed']);
    expect(fs.existsSync(at(t, 'big.txt'))).toBe(false);
  });

  it('look after a job: how it stands, its end, and its end before that', async () => {
    const t = await working();
    const job = await goesOn(t, 'echo begun; while [ ! -e go ]; do sleep 0.02; done; echo through');
    expect((await use(t, 'workspace_job', { job, do: 'look' })).text).toMatch(new RegExp(`^Still running after \\d+ s, as job ${job}\\.`));
    expect(t.steps()[0]).toMatchObject({ state: 'running' });
    const waits = use(t, 'workspace_job', { job, do: 'wait' });
    fs.writeFileSync(at(t, 'go'), '');
    expect((await waits).text).toMatch(/^Ended with 0 after \d+ s\.\nbegun\nthrough\n$/);
    expect(t.steps()).toMatchObject([{ state: 'done', exitCode: 0, tail: 'begun\nthrough\n' }, { command: `look ${job}`, state: 'done' }, { command: `wait ${job}`, state: 'done' }]);

    const other = await goesOn(t);
    expect((await use(t, 'workspace_job', { job: other, do: 'stop' })).text).toMatch(/^Stopped after \d+ s\./);
    expect(t.steps()[3]).toMatchObject({ state: 'stopped' });
    // The machine still knows what an earlier answer has started, but it is not this one's.
    await t.woken.line.run('w_earlier', 'echo of an earlier answer', { waitMs: 5_000 });
    for (const what of ['look', 'wait', 'stop']) {
      expect(await use(t, 'workspace_job', { job: 'w_earlier', do: what })).toEqual({ text: 'There is no such job.', isError: true });
    }
  });
});

describe('what comes back', () => {
  it.each(PROVIDER_IDS)('is never more than the program of %s hands on', async (agent) => {
    const t = await working({ agent });
    const most = bytesInOneAnswer(agent);
    const rows = Array.from({ length: 4_000 }, (_, i) => `Zeile ${i + 1}: Brötchen für 3 €, ein Preis`);
    fs.writeFileSync(at(t, 'rows.txt'), `${rows.join('\n')}\n`);
    let read = '';
    let from = 1;
    for (let parts = 0; from > 0 && parts < 200; parts += 1) {
      const { text } = await use(t, 'workspace_read', { path: 'rows.txt', from });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(most);
      const [, last, next = '0'] = /^\[Lines \d+ to (\d+) of 4000\]\n[^]*?(?:\n\[There is more\. Go on from line (\d+)\.\])?$/.exec(text)!;
      expect(next === '0' || Number(next) === Number(last) + 1).toBe(true);
      read += text.slice(text.indexOf('\n') + 1).replace(/\n\[There is more\..*\]$/, '');
      from = Number(next);
    }
    expect(read).toBe(fs.readFileSync(at(t, 'rows.txt'), 'utf8'));

    // Three bytes for each of the most characters that a command gives back.
    const { text } = await use(t, 'workspace_run', { command: `LC_ALL=C perl -e 'print "€" x 20000, "END"'` });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(most);
    expect(text).toMatch(/^Ended with 0 after \d+ s\.\n€/);
    expect(text).toMatch(/\[60003 bytes in all\. The whole output is in \S+\]\n€[^]*END$/);
    expect(text).not.toContain('\uFFFD');
    // One that stands here whole, but is too much for the smallest.
    const short = await use(t, 'workspace_run', { command: `LC_ALL=C perl -e 'print "€" x 5000, "END"'` });
    expect(Buffer.byteLength(short.text)).toBeLessThanOrEqual(most);
    expect(short.text.endsWith('END')).toBe(true);
    expect(short.text.includes('[15003 bytes in all. The whole output is in ')).toBe(agent === 'antigravity');
  });

  it('says where a line was cut that is longer than one part', async () => {
    const t = await working({ agent: 'antigravity' });
    fs.writeFileSync(at(t, 'one-line.json'), `[${'1,'.repeat(10_000)}1]\nlast\n`);
    const { text } = await use(t, 'workspace_read', { path: 'one-line.json' });
    expect(text).toMatch(/^\[Lines 1 to 1 of 2\]\n\[1,1/);
    expect(text).toMatch(/\[This line is longer than one part[^\]]*\]\n\[There is more\. Go on from line 2\.\]$/);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(7_500);
  });
});
