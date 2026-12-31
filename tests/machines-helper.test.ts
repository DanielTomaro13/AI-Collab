import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import { copyBack, filesIn } from '../src/server/machines/files-back.js';
import { helperArgs } from '../src/server/machines/helper/start.js';
import { LineEnded, MachineLine, Refused, type LineOptions } from '../src/server/machines/line.js';
import { pretendPlace } from '../src/server/machines/places/pretend.js';
import type { AppTask } from './machines-app-child.js';
import { HIDING, goesOn, isAlive, later, numbersIn, openMachine, tempDir, until } from './machines-harness.js';
import { MADE_UP, SIZE } from './machines-made-up.js';

/**
 * The real helper in a pretend machine, which is a folder on this computer. Everything here runs on Linux and on macOS,
 * for an ordinary user too, unless its name says otherwise.
 */

const { headChars, tailChars, outputBytes } = MACHINE_LIMITS;
const HIDDEN = Object.keys(HIDING);
const onLinux = process.platform === 'linux';

/** Whether this Linux lets this user make control groups. Nothing else in here depends on it. */
const canGroup = await (async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ai-collab-machine-'));
  const place = pretendPlace({ dir, config: MADE_UP });
  const ref = await place.make({ id: 'probe', size: SIZE });
  const line = await MachineLine.open(place.line(ref), place.folders(ref));
  const { way } = line;
  await line.close();
  await place.remove(ref);
  fs.rmSync(dir, { recursive: true });
  return way === 'groups';
})();
const notHere = [
  ...(canGroup ? [] : ['ending commands by control groups, which needs Linux and a user who may make them, such as root']),
  ...(onLinux ? [] : ['marks of hidden programs, files of the system, and what others see of the helper, which need Linux']),
];
// Not with the console, which some reporters leave out.
for (const what of notHere) process.stderr.write(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}NOT TESTED HERE (machines-helper): ${what}.\n`);

const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(() => 'done', (error: unknown) => (error instanceof Refused ? error.code : error instanceof LineEnded ? `line ${error.why}` : Promise.reject(error)));

/** What one of the programs of this test does, whatever shell there is. */
const node = (code: string): string => `'${process.execPath}' -e '${code}'`;

/** The number of a program that stands in a folder until the end of the test. */
async function standsIn(folder: string, start: (command: string) => string[] = (command) => ['/bin/sh', '-c', command]): Promise<number> {
  const at = tempDir();
  const [command, ...args] = start(`cd '${folder}' && exec ${goesOn(path.join(at, 'one'))}`);
  spawn(command!, args, { cwd: '/', stdio: 'ignore' });
  return (await numbersIn(at, ['one'])).one!;
}

describe('programs that have nothing to do with the helper', { timeout: 60_000 }, () => {
  /**
   * Runs it with these requests until it ends. It cannot end anybody here, and what it wanted to end is written down. `from`:
   * whoever starts it stands in this folder, and has started something else before.
   */
  async function endedBy(requests: object[], { env = {}, from }: { env?: Record<string, string>; from?: string } = {}): Promise<{ said: unknown[]; ended: string[] }> {
    const written = path.join(tempDir(), 'ended.txt');
    fs.writeFileSync(written, '');
    const only = `import fs from "node:fs"; process.kill = (pid, signal) => { if (signal !== 0) fs.appendFileSync(${JSON.stringify(written)}, pid + "\\n"); return true; };`;
    const start = [process.execPath, '--import', `data:text/javascript;base64,${Buffer.from(only).toString('base64')}`, ...helperArgs()];
    const [command, ...args] = from ? ['/bin/sh', '-c', '(cd / && exec sleep 600) > /dev/null 2>&1 & (cd / && exec "$@"); kill $!', 'sh', ...start] : start;
    const helper = spawn(command!, args, { cwd: from, env: { ...process.env, ...env, AI_COLLAB_GROUPS: 'no' }, stdio: ['pipe', 'pipe', 'inherit'] });
    const said: Buffer[] = [];
    helper.stdout.on('data', (part: Buffer) => said.push(part));
    helper.stdin.end(requests.map((request) => `${JSON.stringify(request)}\n`).join(''));
    await once(helper, 'close');
    const lines = (text: string): string[] => text.split('\n').filter(Boolean);
    const ended = [...new Set(lines(fs.readFileSync(written, 'utf8')))];
    return { said: lines(Buffer.concat(said).toString()).map((line) => JSON.parse(line) as unknown), ended };
  }
  const hello = (folder: string) => ({ id: 1, do: 'hello', folder, outputs: path.join(tempDir(), 'outputs'), limits: { ...MACHINE_LIMITS, quietMs: 60_000 } });

  it('go on when nobody has said hello', async () => {
    expect(await endedBy([])).toEqual({ said: [], ended: [] });
  });

  it('go on when the folder for the work cannot be made', async () => {
    const file = path.join(tempDir(), 'a-file');
    fs.writeFileSync(file, '');
    expect(await endedBy([hello(path.join(file, 'work'))])).toEqual({ said: [{ id: 1, no: 'not_found' }], ended: [] });
  });

  it('go on, because the folder for the work may be none in which others work too', async () => {
    const home = fs.realpathSync(os.homedir());
    for (const folder of ['/', home, path.dirname(home)]) {
      expect(await endedBy([hello(folder)]), folder).toEqual({ said: [{ id: 1, no: 'not_allowed' }], ended: [] });
    }
    expect(await endedBy([hello(path.join(tempDir(), 'work'))])).toEqual({ said: [{ id: 1, ok: expect.objectContaining({ way: 'marks' }) }], ended: [] });
    // The way to the home folder can be a link.
    const link = path.join(tempDir(), 'home');
    fs.symlinkSync(tempDir(), link);
    expect(await endedBy([hello(fs.realpathSync(link))], { env: { HOME: link } })).toEqual({ said: [{ id: 1, no: 'not_allowed' }], ended: [] });
  });

  const isWell = { said: [{ id: 1, ok: expect.objectContaining({ way: 'marks' }) }], ended: [] };

  it('go on when they stand in the folder in a Terminal, because no command has one', async () => {
    const folder = path.join(tempDir(), 'work');
    fs.mkdirSync(folder);
    // `script` gives it one. It takes nothing but a terminal or a pipe for its own input.
    const inTerminal = `: | script ${onLinux ? '-qec "$1" /dev/null' : '-q /dev/null /bin/sh -c "$1"'}`;
    const one = await standsIn(folder, (command) => ['/bin/sh', '-c', inTerminal, 'sh', command]);
    expect(await endedBy([hello(folder)])).toEqual(isWell);
    expect(isAlive(one)).toBe(true);
    // Whoever has none there can have hidden from an earlier helper.
    const other = await standsIn(folder);
    expect((await endedBy([hello(folder)])).ended).toEqual([String(other)]);
  });

  it('go on when they stand behind a link that lies in the place of the folder', async () => {
    const theirs = tempDir();
    await standsIn(theirs);
    const folder = path.join(tempDir(), 'work');
    fs.symlinkSync(theirs, folder);
    expect(await endedBy([hello(folder)])).toEqual(isWell);
  });

  it('go on when whoever started the app stands in the folder', async () => {
    const folder = path.join(tempDir(), 'work');
    fs.mkdirSync(folder);
    expect(await endedBy([hello(folder)], { from: folder })).toEqual(isWell);
  });
});

for (const way of ['groups', 'marks'] as const) {
  describe.runIf(way === 'marks' || canGroup)(way === 'groups' ? 'commands held together by control groups (Linux only)' : 'commands held together by marks', { timeout: 60_000 }, () => {
    const open = (o: LineOptions = {}) => openMachine({ ...o, groups: way === 'groups' });

    it('says which way it uses', async () => {
      expect((await open()).line.way).toBe(way);
    });

    it('ends every program that a command started, however it hides', async () => {
      const m = await open();
      await m.line.run('w_1', `${Object.values(HIDING).join('\n')}\nexec sleep 600`, { waitMs: 0 });
      const numbers = await numbersIn(m.folders.work, HIDDEN);
      expect(Object.entries(numbers).filter(([, pid]) => !isAlive(pid))).toEqual([]);
      const seen = await m.line.stop('w_1');
      expect(seen).toMatchObject({ state: 'stopped', left: 0, goesOn: false });
      expect(Object.entries(numbers).filter(([, pid]) => isAlive(pid))).toEqual([]);
    });

    it('ends them also when the command itself has ended long ago', async () => {
      const m = await open();
      const seen = await m.line.run('w_1', `${Object.values(HIDING).join('\n')}\necho over`);
      expect(seen).toMatchObject({ state: 'ended', code: 0, head: 'over\n', goesOn: true });
      const numbers = await numbersIn(m.folders.work, HIDDEN);
      expect(await m.line.stopAll()).toBe(0);
      expect(Object.entries(numbers).filter(([, pid]) => isAlive(pid))).toEqual([]);
      expect(await m.line.look('w_1')).toMatchObject({ state: 'ended', code: 0, goesOn: false });
    });

    it('ends one command and leaves what the others started', async () => {
      const m = await open();
      await m.line.run('w_1', `${goesOn('one')} & ${goesOn('two')}`, { waitMs: 0 });
      await m.line.run('w_2', `nohup ${goesOn('three')} > /dev/null 2>&1 & ${goesOn('four')}`, { waitMs: 0 });
      const { one, two, three, four } = await numbersIn(m.folders.work, ['one', 'two', 'three', 'four']);
      await m.line.stop('w_1');
      expect([one, two, three, four].map((pid) => isAlive(pid!))).toEqual([false, false, true, true]);
      expect(await m.line.look('w_2')).toMatchObject({ state: 'running' });
      await m.line.stop('w_2');
      expect([three, four].map((pid) => isAlive(pid!))).toEqual([false, false]);
    });

    it('answers when the command ends, although something it started holds the output', async () => {
      const m = await open();
      const began = performance.now();
      const seen = await m.line.run('w_1', `${goesOn('server')} & echo started`);
      expect(performance.now() - began).toBeLessThan(5_000);
      expect(seen).toMatchObject({ state: 'ended', code: 0, head: 'started\n', isWhole: true, goesOn: true });
      await numbersIn(m.folders.work, ['server']);
      expect(await m.line.stop('w_1')).toMatchObject({ state: 'ended', goesOn: false, left: 0 });
    });

    it('answers also when that never stops talking', async () => {
      const m = await open();
      const seen = await m.line.run('w_1', '(while :; do echo more; sleep 0.02; done) & echo started');
      expect(seen).toMatchObject({ state: 'ended', code: 0, goesOn: true });
      expect(await m.line.stop('w_1')).toMatchObject({ goesOn: false, left: 0 });
    });

    it('keeps what such a program says later', async () => {
      const m = await open();
      await m.line.run('w_1', '(while [ ! -e go ]; do sleep 0.05; done; echo late) & echo early');
      fs.writeFileSync(m.at('go'), '');
      for (let i = 0; i < 100 && (await m.line.look('w_1')).head !== 'early\nlate\n'; i += 1) await sleep(50);
      expect(await m.line.look('w_1')).toMatchObject({ head: 'early\nlate\n', goesOn: false });
    });

    it('runs four commands at once and not five', async () => {
      const m = await open();
      const jobs = ['w_1', 'w_2', 'w_3', 'w_4'];
      await Promise.all(jobs.map((job) => m.line.run(job, `echo ${job}; while [ ! -e ${job} ]; do sleep 0.05; done; exit 5`, { waitMs: 300 })));
      expect(await refusal(m.line.run('w_5', 'echo five'))).toBe('too_many_jobs');
      fs.writeFileSync(m.at('w_3'), '');
      expect(await m.line.look('w_3', { waitMs: 20_000 })).toMatchObject({ state: 'ended', code: 5, head: 'w_3\n' });
      expect(await m.line.run('w_5', 'echo five')).toMatchObject({ code: 0, head: 'five\n' });
      for (const job of ['w_1', 'w_2', 'w_4']) expect(await m.line.look(job)).toMatchObject({ state: 'running', head: `${job}\n` });
      expect(await m.line.stopAll()).toBe(0);
      for (const job of ['w_1', 'w_2', 'w_4']) expect(await m.line.look(job)).toMatchObject({ state: 'stopped' });
    });

    it('waits for the output of a command that has ended, also when the computer is too busy to hand it on', async () => {
      const m = await open();
      const at = tempDir();
      // What hands the output on is stopped for a while, as if it had no turn.
      const stop = (job: string) => [
        `own="$(ps -o pgid= -p $$ | tr -d ' ')"`,
        `number="$(ps -ax -o pid= -o pgid= -o comm= | awk -v own="$own" '$2 == own && $3 ~ /(^|\\/)cat$/ { print $1 }')"`,
        `kill -STOP "$number" && echo "$number" > '${at}/new-${job}' && mv '${at}/new-${job}' '${at}/${job}.pid'; echo ${job}`,
      ].join('\n');
      // Several, because the moment in which it goes on and ends is short.
      const jobs = ['w_1', 'w_2', 'w_3', 'w_4'];
      const answers = Promise.all(jobs.map((job) => m.line.run(job, stop(job))));
      const numbers = Object.values(await numbersIn(at, jobs));
      await sleep(600);
      for (const number of numbers) {
        process.kill(number, 'SIGCONT');
        await sleep(30);
      }
      expect(await answers).toMatchObject(jobs.map((job) => ({ state: 'ended', code: 0, head: `${job}\n`, goesOn: false })));
    });

    it('answers thousands of quick commands, each with its own output, and keeps nothing of them', { timeout: 180_000 }, async () => {
      const m = await open();
      const opened = (): number => fs.readdirSync(`/proc/${m.child.pid}/fd`).length;
      const before = onLinux ? opened() : 0;
      let next = 0;
      const wrong: unknown[] = [];
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let i = (next += 1); i <= 2_000; i = next += 1) {
          const { code, head, goesOn: isLeft } = await m.line.run(`w_${i}`, `echo ${i}; exit ${i % 200}`);
          if (code !== i % 200 || head !== `${i}\n` || isLeft) wrong.push({ i, code, head, isLeft });
        }
      }));
      expect(wrong).toEqual([]);
      expect(await refusal(m.line.look('w_1'))).toBe('no_such_job');
      expect((await m.line.look('w_2000')).head).toBe('2000\n');
      // Only Linux shows what another program has open.
      if (onLinux) expect(opened()).toBeLessThan(before + 10);
      expect(fs.readdirSync(m.folders.outputs)).toEqual([]);
    });

    it('ends everything when the app is silent for too long, and not before', async () => {
      const m = await open();
      const { child, say } = speak(m.place.line(m.ref));
      say({ id: 1, do: 'hello', ...m.folders, folder: m.folders.work, limits: { ...LIMITS, quietMs: 4_000 } });
      say({ id: 2, do: 'run', job: 'w_1', command: Object.values(HIDING).join('\n'), waitMs: 0 });
      const numbers = Object.values(await numbersIn(m.folders.work, HIDDEN));
      // Each sign begins the time anew.
      for (let i = 0; i < 5; i += 1) {
        await sleep(1_000);
        say({ id: 3 + i, do: 'beat' });
      }
      const lastSign = performance.now();
      expect(numbers.filter(isAlive)).toHaveLength(HIDDEN.length);
      expect(child.exitCode).toBeNull();
      const [code] = child.exitCode === null ? await once(child, 'exit') : [child.exitCode];
      expect(code).toBe(0);
      expect(performance.now() - lastSign).toBeGreaterThan(3_000);
      expect(numbers.filter(isAlive)).toEqual([]);
    });

    it('ends everything when the app is killed', async () => {
      const dir = tempDir();
      const task: AppTask = { dir, groups: way === 'groups', command: Object.values(HIDING).join('\n') };
      const app = spawn(process.execPath, ['--import', 'tsx', 'tests/machines-app-child.ts', JSON.stringify(task)], { stdio: ['ignore', 'pipe', 'inherit'] });
      later(() => app.kill('SIGKILL'));
      await once(app.stdout, 'data');
      const place = pretendPlace({ dir, config: MADE_UP, groups: way === 'groups' });
      const ref = 'pretend-m1';
      later(() => place.remove(ref));
      const numbers = Object.values(await numbersIn(place.folders(ref).work, HIDDEN));
      app.kill('SIGKILL');
      await once(app, 'exit');
      await until(() => !numbers.some(isAlive));
      expect(numbers.filter(isAlive)).toEqual([]);
      // The machine itself is still on, and the next start of the app sees that.
      expect(await place.list()).toEqual([{ ref, isOn: true }]);
    });

    it('takes a new line after a command has ended the helper, and ends what was left', async () => {
      const m = await open();
      const waiting = m.line.run('w_1', `${Object.values(HIDING).join('\n')}\nwhile [ ! -e go ]; do sleep 0.05; done; kill -9 ${m.child.pid}; exec sleep 600`);
      const numbers = Object.values(await numbersIn(m.folders.work, HIDDEN));
      fs.writeFileSync(m.at('go'), '');
      expect(await refusal(waiting)).toBe('line ended');
      expect(await refusal(m.line.look('w_1'))).toBe('line ended');
      const line = await MachineLine.open(m.place.line(m.ref), m.folders);
      expect(numbers.filter(isAlive)).toEqual([]);
      expect(await line.run('w_1', 'echo again')).toMatchObject({ head: 'again\n' });
    });

    it('is off only when nothing runs any more', async () => {
      const m = await open();
      await m.line.run('w_1', Object.values(HIDING).join('\n'));
      const numbers = Object.values(await numbersIn(m.folders.work, HIDDEN));
      await m.place.off(m.ref);
      expect(numbers.filter(isAlive)).toEqual([]);
      expect(await m.place.list()).toEqual([{ ref: m.ref, isOn: false }]);
      expect(m.line.ended?.why).toBe('ended');
    });
  });
}

describe.runIf(canGroup)('control groups (Linux only)', { timeout: 60_000 }, () => {
  it('are all that ends with a command, also when it has ended before', async () => {
    const m = await openMachine();
    await m.line.run('w_1', 'echo 1');
    const other = await standsIn(m.folders.work);
    expect(await m.line.stop('w_1')).toMatchObject({ state: 'ended', left: 0 });
    expect(await m.line.stopAll()).toBe(0);
    expect(isAlive(other)).toBe(true);
  });

  it('end also what has left the folder and forgotten everything', async () => {
    const m = await openMachine();
    await m.line.run('w_1', `there="$PWD"; cd /; env -i PATH="$PATH" perl -MPOSIX=setsid -e 'fork and exit; setsid; fork and exit; exec @ARGV' sh -c 'echo $$ > "$0/far.tmp"; mv "$0/far.tmp" "$0/far.pid"; exec sleep 600' "$there" > /dev/null 2>&1`);
    const { far } = await numbersIn(m.folders.work, ['far']);
    expect(isAlive(far!)).toBe(true);
    expect(await m.line.stop('w_1')).toMatchObject({ left: 0 });
    expect(isAlive(far!)).toBe(false);
  });

  it('leave none behind', async () => {
    const groups = (): string[] => execFileSync('find', ['/sys/fs/cgroup', '-name', `ai-collab-${m.child.pid}*`], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const m = await openMachine();
    await m.line.run('w_1', 'echo 1');
    await m.line.run('w_2', `${goesOn('two')} &`);
    await numbersIn(m.folders.work, ['two']);
    expect(groups()).toHaveLength(1);
    expect(fs.readdirSync(groups()[0]!, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name)).toEqual(['w_2']);
    await m.line.close();
    expect(groups()).toEqual([]);
  });
});

describe.runIf(onLinux)('marks (Linux only)', { timeout: 60_000 }, () => {
  // macOS does not show the variables of the programs that come with it, so there the folder has to be enough.
  it('find a hidden program of one command while another one goes on', async () => {
    const m = await openMachine({ groups: false });
    await m.line.run('w_1', HIDING.setsid!);
    await m.line.run('w_2', `${goesOn('other')} &`);
    const { setsid, other } = await numbersIn(m.folders.work, ['setsid', 'other']);
    expect(await m.line.stop('w_1')).toMatchObject({ left: 0 });
    expect([isAlive(setsid!), isAlive(other!)]).toEqual([false, true]);
  });
});

describe('a command', { timeout: 60_000 }, () => {
  it('runs in the folder of the conversation, and says how it ended', async () => {
    const m = await openMachine();
    expect(fs.readdirSync(m.folders.work).sort()).toEqual(['from-you', 'results']);
    expect(await m.line.run('w_1', 'pwd; echo wrong >&2; exit 3')).toMatchObject({
      state: 'ended', code: 3, signal: null, head: `${m.folders.work}\nwrong\n`, tail: '', isWhole: true, file: null, goesOn: false,
    });
    expect(await m.line.run('w_2', 'kill -9 $$')).toMatchObject({ state: 'ended', code: null, signal: 'SIGKILL', bytes: 0 });
    expect(await m.line.run('w_3', 'no-such-program')).toMatchObject({ code: 127, head: expect.stringContaining('not found') });
  });

  it('finds its folder again after a command has deleted it', async () => {
    const m = await openMachine();
    await m.line.run('w_1', 'rm -rf "$PWD"');
    expect(fs.existsSync(m.folders.work)).toBe(false);
    expect(await m.line.run('w_2', 'pwd')).toMatchObject({ code: 0, head: `${m.folders.work}\n` });
  });

  it('keeps the order of what it says and what it complains about, also through /dev/stderr', async () => {
    const m = await openMachine();
    const seen = await m.line.run('w_1', 'echo 1; echo 2 >&2; echo 3; echo 4 > /dev/stderr; echo 5 | tee /dev/stderr');
    expect(seen).toMatchObject({ code: 0, head: '1\n2\n3\n4\n5\n5\n' });
  });

  it('is taken as it is written, with every sign and up to its longest', async () => {
    const m = await openMachine();
    const signs = `'"\\$(x)\`y\` \u2028 \u2029 é 漢 🙂`;
    expect((await m.line.run('w_1', `cat <<'END'\n${signs}\nEND`)).head).toBe(`${signs}\n`);
    const signsMost = MACHINE_LIMITS.commandChars - 'echo  | wc -c'.length;
    const long = `echo ${'漢'.repeat(signsMost)} | wc -c`;
    expect((await m.line.run('w_2', long)).head.trim()).toBe(String(signsMost * 3 + 1));
    expect(await refusal(m.line.run('w_3', 'x'.repeat(MACHINE_LIMITS.commandChars + 1)))).toBe('too_big');
    expect(await refusal(m.line.run('w_4', 'echo a\0b'))).toBe('not_text');
  });

  it('can be waited for, looked at and stopped', async () => {
    const m = await openMachine();
    const began = await m.line.run('w_1', 'echo one; while [ ! -e go ]; do sleep 0.05; done; echo two', { waitMs: 500 });
    expect(began).toMatchObject({ state: 'running', code: null, head: 'one\n' });
    const waiting = m.line.look('w_1', { waitMs: 30_000 });
    fs.writeFileSync(m.at('go'), '');
    expect(await waiting).toMatchObject({ state: 'ended', code: 0, head: 'one\ntwo\n' });
    expect(await m.line.look('w_1')).toMatchObject({ state: 'ended', head: 'one\ntwo\n' });
    expect(await refusal(m.line.look('w_2'))).toBe('no_such_job');
    expect(await refusal(m.line.stop('w_2'))).toBe('no_such_job');
  });

  it('goes on when nobody waits for it any more', async () => {
    const m = await openMachine();
    const stop = new AbortController();
    const waiting = m.line.run('w_1', 'while [ ! -e go ]; do sleep 0.05; done; echo done', { signal: stop.signal });
    await sleep(200);
    stop.abort(new Error('nobody waits'));
    await expect(waiting).rejects.toThrow('nobody waits');
    expect(await m.line.look('w_1')).toMatchObject({ state: 'running' });
    fs.writeFileSync(m.at('go'), '');
    expect(await m.line.look('w_1', { waitMs: 30_000 })).toMatchObject({ head: 'done\n' });
    // The answer to the first question has come meanwhile, and it has not disturbed anything.
    expect(m.line.ended).toBeNull();
  });

  it('ends when it has run for the longest time there is', async () => {
    const m = await openMachine({ jobMs: 500 });
    expect(await m.line.run('w_1', 'sleep 600')).toMatchObject({ state: 'stopped' });
  });
});

describe('what a command says', { timeout: 60_000 }, () => {
  it('comes back whole when it is short, and without a file', async () => {
    const m = await openMachine();
    const seen = await m.line.run('w_1', node(`process.stdout.write("x".repeat(${headChars + tailChars}))`));
    expect(seen).toMatchObject({ bytes: headChars + tailChars, tail: '', isWhole: true, file: null });
    expect(seen.head).toHaveLength(headChars + tailChars);
  });

  it('comes back as its beginning and its end when it is long, and lies whole in a file', async () => {
    const m = await openMachine();
    const seen = await m.line.run('w_1', node('for (let i = 0; i < 20000; i++) console.log("line " + i)'));
    const whole = Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`).join('');
    expect(seen).toMatchObject({ code: 0, bytes: whole.length, isWhole: false, file: path.join(m.folders.outputs, 'w_1.txt') });
    expect(seen.head).toBe(whole.slice(0, headChars));
    expect(seen.tail).toBe(whole.slice(-tailChars));
    expect(fs.readFileSync(seen.file!, 'utf8')).toBe(whole);
  });

  it('is never cut inside a character', async () => {
    const m = await openMachine();
    for (const [job, before] of [['w_1', ''], ['w_2', 'x'], ['w_3', 'xy']] as const) {
      const seen = await m.line.run(job, node(`process.stdout.write("${before}" + "🙂".repeat(20000))`));
      expect(seen.head + seen.tail).not.toMatch(/[\ufffd\p{Cs}]/u);
      expect(seen.tail.length).toBeGreaterThan(tailChars - 2);
    }
  });

  it('may be anything', async () => {
    const m = await openMachine();
    const seen = await m.line.run('w_1', node('process.stdout.write(Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256)))'));
    expect(seen).toMatchObject({ code: 0, bytes: 512, isWhole: true });
    expect(seen.head).toContain('\0');
    expect(m.line.ended).toBeNull();
  });

  it('may be 100 MB: the file ends at its limit but has the end, and the helper stays small', async () => {
    const m = await openMachine();
    const seen = await m.line.run('w_1', 'echo first; yes "a line that comes back again and again" | head -c 100000000; echo; echo last', { waitMs: 60_000 });
    expect(seen).toMatchObject({ state: 'ended', code: 0, bytes: 100_000_012, isWhole: false });
    expect(seen.head.startsWith('first\na line')).toBe(true);
    expect(seen.tail.endsWith('\nlast\n')).toBe(true);
    const { size } = fs.statSync(seen.file!);
    expect(size).toBeLessThanOrEqual(outputBytes);
    expect(size).toBeGreaterThan(outputBytes - 1_000);
    const end = fs.readFileSync(seen.file!).subarray(-40_000).toString();
    expect(end).toMatch(/\n\[\d+ bytes were left out here\]\n/);
    expect(end.endsWith('\nlast\n')).toBe(true);
    const left = Number(/\[(\d+) bytes/.exec(end)![1]);
    expect(size - `\n[${left} bytes were left out here]\n`.length + left).toBe(100_000_012);
    const memoryKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(m.child.pid)], { encoding: 'utf8' }));
    expect(memoryKb).toBeLessThan(300_000);
  });

  it('is kept for a while, and the oldest goes first when it is too much', async () => {
    const MB = 1024 * 1024;
    const m = await openMachine({ outputBytes: MB, outputsBytes: 4 * MB });
    const long = 'head -c 1000000 /dev/zero | tr "\\0" x';
    const names = (): string[] => fs.readdirSync(m.folders.outputs).sort();
    for (let i = 1; i <= 7; i += 1) {
      await m.line.run(`w_${i}`, long);
      const at = Date.now() / 1000 - 100 + i;
      fs.utimesSync(path.join(m.folders.outputs, `w_${i}.txt`), at, at);
    }
    expect(names()).toEqual(['w_4.txt', 'w_5.txt', 'w_6.txt', 'w_7.txt']);
    // Too old, although there is room.
    for (const name of ['w_4.txt', 'w_5.txt']) fs.rmSync(path.join(m.folders.outputs, name));
    const old = (Date.now() - MACHINE_LIMITS.outputsMs - 60_000) / 1000;
    fs.utimesSync(path.join(m.folders.outputs, 'w_7.txt'), old, old);
    await m.line.run('w_8', long);
    expect(names()).toEqual(['w_6.txt', 'w_8.txt']);
  });
});

describe('texts in the machine', () => {
  it('are read in whole lines, part by part', async () => {
    const m = await openMachine();
    const lines = Array.from({ length: 3_000 }, (_, i) => `${i + 1} ${'ü'.repeat(i % 50)}\n`);
    fs.writeFileSync(m.at('long.txt'), lines.join(''));
    let from: number | null = 1;
    let text = '';
    let parts = 0;
    while (from !== null) {
      const part = await m.line.read('long.txt', { from, mostBytes: 7_500 });
      expect(part.lines).toBe(3_000);
      expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(7_500);
      expect(part.text.startsWith(`${from} `)).toBe(true);
      text += part.text;
      from = part.next;
      parts += 1;
    }
    expect(text).toBe(lines.join(''));
    expect(parts).toBeGreaterThan(10);
    expect(await m.line.read('long.txt', { from: 5_000 })).toEqual({ text: '', lines: 3_000, next: null, isCut: false });
  });

  it('show the beginning of a line that is too long, and go on behind it', async () => {
    const m = await openMachine();
    fs.writeFileSync(m.at('wide.txt'), `short\n${'🙂'.repeat(5_000)}\nend`);
    expect(await m.line.read('wide.txt', { mostBytes: 1_001 })).toEqual({ text: 'short\n', lines: 3, next: 2, isCut: false });
    expect(await m.line.read('wide.txt', { from: 2, mostBytes: 1_001 })).toEqual({ text: '🙂'.repeat(250), lines: 3, next: 3, isCut: true });
    expect(await m.line.read('wide.txt', { from: 3 })).toEqual({ text: 'end', lines: 3, next: null, isCut: false });
  });

  it('are refused when they are no texts, and nothing hangs', async () => {
    const m = await openMachine();
    fs.writeFileSync(m.at('picture.png'), Buffer.from([0x89, 0x50, 0, 1]));
    fs.writeFileSync(m.at('latin.txt'), Buffer.from([0x67, 0xfc, 0x6e]));
    fs.writeFileSync(m.at('big.txt'), 'x'.repeat(MACHINE_LIMITS.readBytes + 1));
    fs.symlinkSync('turn', m.at('turn'));
    execFileSync('mkfifo', [m.at('pipe')]);
    const read = async (name: string): Promise<string> => refusal(m.line.read(name));
    expect(await read('picture.png')).toBe('not_text');
    expect(await read('latin.txt')).toBe('not_text');
    expect(await read('big.txt')).toBe('too_big');
    expect(await read('nothing.txt')).toBe('not_found');
    expect(await read('results')).toBe('is_folder');
    expect(await read('turn')).toBe('link');
    expect(await read('pipe')).toBe('not_a_file');
    expect(await read('/dev/zero')).toBe('not_a_file');
    expect(await refusal(m.line.write('pipe', 'x'))).toBe('not_a_file');
    expect(await refusal(m.line.write('results', 'x'))).toBe('is_folder');
    expect(await refusal(m.line.write('big.txt', 'x'.repeat(MACHINE_LIMITS.writeBytes + 1)))).toBe('too_big');
  });

  it.runIf(onLinux)('are read from the system too, where sizes are not told (Linux only)', async () => {
    const m = await openMachine();
    expect((await m.line.read('/proc/self/status')).text).toContain('Pid:');
  });

  it('are written with their folders, and keep who may run them', async () => {
    const m = await openMachine();
    await m.line.write('new/deep/run.sh', '#!/bin/sh\necho "🙂 \u2028"\n');
    expect(fs.readFileSync(m.at('new/deep/run.sh'), 'utf8')).toBe('#!/bin/sh\necho "🙂 \u2028"\n');
    fs.chmodSync(m.at('new/deep/run.sh'), 0o755);
    await m.line.write('new/deep/run.sh', '#!/bin/sh\necho 2\n');
    expect(fs.statSync(m.at('new/deep/run.sh')).mode & 0o777).toBe(0o755);
    expect((await m.line.run('w_1', './new/deep/run.sh')).head).toBe('2\n');
    await m.line.write('~/note.txt', 'at home');
    expect((await m.line.run('w_2', 'cat ~/note.txt')).head).toBe('at home');
    await m.line.write(m.at('long.txt'), 'x'.repeat(MACHINE_LIMITS.writeBytes));
    expect(fs.statSync(m.at('long.txt')).size).toBe(MACHINE_LIMITS.writeBytes);
  });

  it('are changed only where the old text is, and only when that is one place', async () => {
    const m = await openMachine();
    fs.writeFileSync(m.at('a.txt'), 'one\ntwo\ntwo\nthree $& $1\n');
    expect(await m.line.change('a.txt', 'three $& $1', 'four $& $$')).toBe(4);
    expect(fs.readFileSync(m.at('a.txt'), 'utf8')).toBe('one\ntwo\ntwo\nfour $& $$\n');
    expect(await refusal(m.line.change('a.txt', 'two', 'x'))).toBe('old_twice');
    expect(await refusal(m.line.change('a.txt', 'five', 'x'))).toBe('old_missing');
    expect(await refusal(m.line.change('a.txt', '', 'x'))).toBe('old_empty');
    expect(await refusal(m.line.change('b.txt', 'x', 'y'))).toBe('not_found');
    expect(fs.readFileSync(m.at('a.txt'), 'utf8')).toBe('one\ntwo\ntwo\nfour $& $$\n');
  });

  it('are found with the other kind of line ends, and keep it', async () => {
    const m = await openMachine();
    fs.writeFileSync(m.at('dos.txt'), 'one\r\ntwo\r\nthree\r\n');
    expect(await m.line.change('dos.txt', 'one\ntwo', '1\n2\n2.5')).toBe(1);
    expect(fs.readFileSync(m.at('dos.txt'), 'utf8')).toBe('1\r\n2\r\n2.5\r\nthree\r\n');
  });
});

describe('files on their way in and out', { timeout: 60_000 }, () => {
  it('arrive as they were', async () => {
    const m = await openMachine();
    const big = Buffer.alloc(300_001, 'abcdefg');
    async function* pieces(): AsyncGenerator<Buffer> {
      for (let at = 0; at < big.length; at += 70_000) yield big.subarray(at, at + 70_000);
    }
    await m.line.put('from-you/Prices 🙂.xlsx', pieces());
    await m.line.put('from-you/empty', Buffer.alloc(0));
    await m.line.put('from-you/tool', Buffer.from('#!/bin/sh\necho ok\n'), { mayRun: true });
    expect(fs.readFileSync(m.at('from-you', 'Prices 🙂.xlsx')).equals(big)).toBe(true);
    expect(fs.readdirSync(m.at('from-you')).sort()).toEqual(['Prices 🙂.xlsx', 'empty', 'tool']);
    expect((await m.line.run('w_1', 'from-you/tool')).head).toBe('ok\n');

    const back = path.join(tempDir(), 'back');
    const copied = await copyBack(m.line, 'from-you/Prices 🙂.xlsx', back, { mostBytes: big.length });
    expect(fs.readFileSync(back).equals(big)).toBe(true);
    expect(copied.bytes).toBe(big.length);
    expect(copied.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(back).mode & 0o777).toBe(0o600);
    expect(await copyBack(m.line, 'from-you/empty', `${back}-2`, { mostBytes: 10 })).toMatchObject({ bytes: 0 });
  });

  it('do not go through a link that somebody put on the way', async () => {
    const m = await openMachine();
    const other = tempDir();
    fs.writeFileSync(path.join(other, 'private.txt'), 'private');
    fs.rmSync(m.at('from-you'), { recursive: true });
    fs.symlinkSync(other, m.at('from-you'));
    expect(await refusal(m.line.put('from-you/new.txt', Buffer.from('x')))).toBe('link');
    expect(fs.readdirSync(other)).toEqual(['private.txt']);
    const back = path.join(tempDir(), 'back');
    expect(await refusal(copyBack(m.line, 'from-you/private.txt', back, { mostBytes: 100 }))).toBe('link');
    expect(fs.existsSync(back)).toBe(false);
    expect(await filesIn(m.line, 'from-you')).toEqual({ files: [], leftOut: 0, isAll: true });
  });

  it('can be anything when a line is opened, and the rest still works', async () => {
    const m = await openMachine();
    fs.rmSync(m.at('from-you'), { recursive: true });
    fs.symlinkSync('nowhere', m.at('from-you'));
    fs.rmSync(m.at('results'), { recursive: true });
    fs.writeFileSync(m.at('results'), 'a file');
    fs.rmSync(m.folders.outputs, { recursive: true });
    fs.writeFileSync(m.folders.outputs, 'a file');
    await m.line.close();
    const line = await MachineLine.open(m.place.line(m.ref), m.folders);
    expect(await filesIn(line, 'results')).toEqual({ files: [], leftOut: 0, isAll: true });
    const long = await line.run('w_1', 'yes | head -c 20000');
    expect(long).toMatchObject({ code: 0, bytes: 20_000, isWhole: false, file: null });
    expect(long.tail).toHaveLength(tailChars);
  });

  it('are plain files only', async () => {
    const m = await openMachine();
    fs.mkdirSync(m.at('results/deep/deeper'), { recursive: true });
    fs.writeFileSync(m.at('results/a.pdf'), 'a');
    fs.writeFileSync(m.at('results/deep/deeper/b.pdf'), 'bb');
    fs.symlinkSync('/etc/hosts', m.at('results/hosts'));
    fs.symlinkSync('/etc', m.at('results/etc'));
    execFileSync('mkfifo', [m.at('results/pipe')]);
    fs.writeFileSync(m.at('results/two\nlines'), 'x');
    fs.writeFileSync(m.at('results/gnp\u202e.exe'), 'x');
    const { files, leftOut, isAll } = await filesIn(m.line, 'results');
    expect(files.map(({ path: name, bytes }) => [name, bytes]).sort()).toEqual([['a.pdf', 1], ['deep/deeper/b.pdf', 2]]);
    expect(Math.abs(files[0]!.changedAt - Date.now())).toBeLessThan(60_000);
    expect({ leftOut, isAll }).toEqual({ leftOut: 5, isAll: true });
    for (const name of ['hosts', 'etc', 'pipe']) {
      expect(await refusal(copyBack(m.line, `results/${name}`, path.join(tempDir(), 'x'), { mostBytes: 1e9 }))).toMatch(/^(link|not_a_file)$/);
    }
    expect(await refusal(copyBack(m.line, 'results/deep', path.join(tempDir(), 'x'), { mostBytes: 1e9 }))).toBe('is_folder');
    expect(await filesIn(m.line, 'no-such-folder')).toEqual({ files: [], leftOut: 0, isAll: true });
  });

  it('are listed part by part, and not without end', async () => {
    const m = await openMachine();
    for (let i = 0; i < 2_500; i += 1) fs.writeFileSync(m.at('results', `file ${i}`), '');
    const seen = await filesIn(m.line, 'results');
    expect(new Set(seen.files.map((file) => file.path)).size).toBe(2_500);
    expect(seen.isAll).toBe(true);
    for (let i = 2_500; i < 5_100; i += 1) fs.writeFileSync(m.at('results', `file ${i}`), '');
    expect(await filesIn(m.line, 'results')).toMatchObject({ files: { length: MACHINE_LIMITS.filesLookedAt }, isAll: false });
    fs.mkdirSync(m.at('deep', ...Array.from({ length: 40 }, () => 'd')), { recursive: true });
    expect(await filesIn(m.line, 'deep')).toEqual({ files: [], leftOut: 0, isAll: false });
  });

  it('may have the longest and oddest names, and still come through', async () => {
    const m = await openMachine();
    // Linux takes any bytes as a name. macOS takes only text, but more of it.
    const nameOf = (i: number): Buffer => (onLinux ? Buffer.concat([Buffer.alloc(250, 0xff), Buffer.from(String(i))]) : Buffer.from('漢'.repeat(250) + i));
    for (let i = 0; i < 900; i += 1) {
      const file = Buffer.concat([Buffer.from(m.at('results/')), nameOf(i)]);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, 0, 0);
    }
    const { files, leftOut, isAll } = await filesIn(m.line, 'results');
    expect({ all: files.length + leftOut, isAll }).toEqual({ all: 900, isAll: true });
    expect(m.line.ended).toBeNull();
  });

  it('are not copied while somebody writes into them', async () => {
    const m = await openMachine();
    await m.line.run('w_1', 'head -c 5000000 /dev/zero > results/log; while :; do echo more >> results/log; done', { waitMs: 500 });
    const to = tempDir();
    expect(await refusal(copyBack(m.line, 'results/log', path.join(to, 'log'), { mostBytes: 1e9 }))).toBe('being_saved');
    await m.line.stopAll();
    // Its size may stay the same meanwhile.
    fs.writeFileSync(m.at('results/same'), Buffer.alloc(5_000_000));
    await m.line.run('w_2', 'while :; do printf x | dd of=results/same bs=1 seek=100 conv=notrunc 2> /dev/null; done', { waitMs: 500 });
    expect(await refusal(copyBack(m.line, 'results/same', path.join(to, 'same'), { mostBytes: 1e9 }))).toBe('being_saved');
    expect(fs.readdirSync(to)).toEqual([]);
    await m.line.stopAll();
    expect((await copyBack(m.line, 'results/log', path.join(to, 'log'), { mostBytes: 1e9 })).bytes).toBe(fs.statSync(m.at('results/log')).size);
    expect(await refusal(copyBack(m.line, 'results/log', path.join(to, 'log 2'), { mostBytes: 1_000 }))).toBe('too_big');
    expect(fs.readdirSync(to)).toEqual(['log']);
  });
});

/** Speaks with the helper without the app's end of the line. */
function speak(child: ChildProcess): { child: ChildProcess; say(message: object): void; heard: string[] } {
  later(() => child.kill('SIGKILL'));
  const heard: string[] = [];
  child.stdout!.on('data', (chunk: Buffer) => heard.push(chunk.toString()));
  return { child, heard, say: (message) => void child.stdin!.write(`${JSON.stringify(message)}\n`) };
}
const LIMITS = {
  jobs: 4, headChars, tailChars, outputBytes, outputsBytes: MACHINE_LIMITS.outputsBytes, outputsMs: MACHINE_LIMITS.outputsMs,
  readBytes: MACHINE_LIMITS.readBytes, pieceBytes: MACHINE_LIMITS.pieceBytes, listed: MACHINE_LIMITS.listed, jobMs: 60_000, quietMs: 90_000,
};

describe('the text of the helper', { timeout: 60_000 }, () => {
  it('comes through a shell as it is', async () => {
    const args = helperArgs();
    expect(args.join('')).not.toMatch(/['\\$`\n!]/);
    const { child, say, heard } = speak(spawn('/bin/sh', ['-c', `exec '${process.execPath}' ${args.map((arg) => `'${arg}'`).join(' ')}`], { stdio: ['pipe', 'pipe', 'inherit'] }));
    const dir = tempDir();
    say({ id: 1, do: 'hello', folder: path.join(dir, 'work'), outputs: path.join(dir, 'outputs'), limits: LIMITS });
    await once(child.stdout!, 'data');
    expect(JSON.parse(heard.join(''))).toEqual({ id: 1, ok: { node: process.version, way: canGroup ? 'groups' : 'marks' } });
    child.stdin!.end();
    expect(await once(child, 'exit')).toEqual([0, null]);
  });

  it('is short enough for one argument on every system', () => {
    // Linux takes 128 KB for one, and in the machine there may be a shell with a line of its own around it.
    expect(Math.max(...helperArgs().map((arg) => arg.length))).toBeLessThan(100_000);
  });

  it('needs nothing but Node', () => {
    const text = fs.readFileSync('src/server/machines/helper/helper.mjs', 'utf8');
    const from = [...text.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]!);
    expect(from.length).toBeGreaterThan(5);
    expect(from.filter((name) => !name.startsWith('node:'))).toEqual([]);
    expect(from.filter((name) => /net|http|dgram|tls|dns/.test(name))).toEqual([]);
  });

  it('goes along with the built server', () => {
    const { scripts } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(scripts['build:server']).toContain('cp src/server/machines/helper/helper.mjs dist/src/server/machines/helper/');
  });

  it.runIf(onLinux)('does not fill the list of programs that runs in the machine (Linux only)', async () => {
    const m = await openMachine();
    const seen = await m.line.run('w_1', `ps -ww -o command= -p ${m.child.pid}`);
    expect(seen.head.trim()).toBe('ai-collab helper');
  });
});

describe('a pretend machine', { timeout: 60_000 }, () => {
  it('exists only where every agent is a made-up one', () => {
    const { providers } = MADE_UP;
    const real = { providers: { ...providers, grok: { ...providers.grok, transport: 'cli' as const } } };
    expect(() => pretendPlace({ dir: tempDir(), config: real })).toThrow('only for tests');
  });

  it('is made, switched and removed like a real one', async () => {
    const dir = tempDir();
    const place = pretendPlace({ dir, config: MADE_UP });
    expect(await place.check()).toEqual({ isPossible: true });
    const ref = await place.make({ id: 'm/../1', size: SIZE });
    expect(path.dirname(place.folders(ref).work)).toBe(path.join(dir, ref));
    expect(await place.settings(ref)).toMatchObject({ size: SIZE });
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
    await expect(place.make({ id: 'm/../1', size: SIZE })).rejects.toThrow();
    await place.wake(ref);
    expect(await place.list()).toEqual([{ ref, isOn: true }]);
    await place.off(ref);
    // The program of a real place wakes a machine when somebody runs something in it, so whoever comes late must not.
    const line = await MachineLine.open(place.line(ref), place.folders(ref));
    expect(await place.list()).toEqual([{ ref, isOn: true }]);
    await line.write('a.txt', 'stays');
    await place.off(ref);
    expect(fs.readFileSync(path.join(place.folders(ref).work, 'a.txt'), 'utf8')).toBe('stays');
    await place.remove(ref);
    expect(await place.list()).toEqual([]);
    for (const name of [ref, '../x', '', 'pretend-']) await expect(place.wake(name)).rejects.toThrow('There is no such workspace.');
  });
});
