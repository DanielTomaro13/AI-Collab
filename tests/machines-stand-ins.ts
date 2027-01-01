import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { helperArgs } from '../src/server/machines/helper/start.js';
import { LineEnded, MachineLine, Refused } from '../src/server/machines/line.js';
import { later, tempDir } from './machines-harness.js';

/** For tests of `fill` and `walk`: a helper that says what a test wants, and a true one for which something goes wrong. */

export interface Asked { id: number; do: string; [name: string]: unknown }

/** `answer` gives what the helper says to a question, whatever it was. What it does not answer is answered as by a true one. */
export async function sayingLine(answer: (request: Asked) => unknown): Promise<{ line: MachineLine; asked: Asked[] }> {
  const asked: Asked[] = [];
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr: null, exitCode: null, signalCode: null, kill: () => child.emit('exit'),
  });
  let rest = '';
  stdin.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk.toString()).split('\n');
    rest = lines.pop()!;
    for (const request of lines.map((one) => JSON.parse(one) as Asked)) {
      asked.push(request);
      const known: Record<string, unknown> = { hello: { node: 'v24.1.0', way: 'groups' }, beat: { all: 100, free: 50 } };
      stdout.write(`${JSON.stringify({ id: request.id, ok: known[request.do] ?? answer(request) ?? {} })}\n`);
    }
  });
  stdin.once('end', () => child.emit('exit'));
  const line = await MachineLine.open(child as unknown as ChildProcess, { work: '/work', outputs: '/outputs' });
  later(() => line.close());
  asked.length = 0;
  return { line, asked };
}

/** A true helper in which `code` has changed something first. `fs` is there for it. */
export async function changedMachine(code: string): Promise<{ line: MachineLine; child: ChildProcess; at(...names: string[]): string }> {
  const dir = tempDir();
  const [work, outputs, home] = ['work', 'outputs', 'home'].map((name) => path.join(dir, name)) as [string, string, string];
  fs.mkdirSync(home);
  const first = Buffer.from(`import fs from "node:fs"; ${code}`).toString('base64');
  const child = spawn(process.execPath, ['--import', `data:text/javascript;base64,${first}`, ...helperArgs()], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: home, AI_COLLAB_GROUPS: 'no' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  later(() => child.kill('SIGKILL'));
  const line = await MachineLine.open(child, { work, outputs });
  later(() => line.close());
  return { line, child, at: (...names) => path.join(work, ...names) };
}

/** How a request ended: `done`, the reason why it was refused, or why the line ended. */
export const endOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => 'done', (error: unknown) => (error instanceof Refused ? error.code : error instanceof LineEnded ? `line ${error.why}` : Promise.reject(error)));

/** Everything below a folder, with `/` behind the folders. */
export function namesBelow(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? [`${entry.name}/`, ...namesBelow(path.join(folder, entry.name)).map((name) => `${entry.name}/${name}`)] : [entry.name],
  ).sort();
}
