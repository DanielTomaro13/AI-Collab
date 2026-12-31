import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Msb, type Ran } from '../src/server/machines/msb.js';
import { flagsFor, vmPlace, whatDiffers } from '../src/server/machines/places/vm.js';
import { prepare, systemOf, thisComputer } from '../src/server/machines/prepare.js';
import { bytesOnDisk, machineDir, programFile, removeFolder, removeTree, vmFolder } from '../src/server/machines/vm-folder.js';
import { networkNow, tryWall } from '../src/server/machines/wall-check.js';

/**
 * A trial with the real program: what a saved state of a machine costs, whether a machine that is made from one has the same
 * walls, and what is left when something goes wrong. Belongs on a computer that is thrown away, on Linux in the home of
 * `made-up-home/lay-out.sh`. Everything it finds out stands in lines with "TRIAL". Each part has machines of its own and
 * tidies up, so a part that breaks takes no other with it.
 */
const DIR = process.env.AI_COLLAB_REAL_WORKSPACE;
/** The same on a small disk of its own, because a full one would end more than this trial. */
const SMALL = process.env.AI_COLLAB_REAL_WORKSPACE_SMALL;
/** What has arrived in the made-up home. */
const KNOCKS = process.env.AI_COLLAB_REAL_WORKSPACE_KNOCKS;

const MB = 1024 ** 2;
const MINUTE = 60_000;
const SIZE = { processors: 2, memoryMb: 2_048, diskGb: 5 };
const NODE = '/usr/local/bin/node';
const ROUTER_OUTSIDE = '198.51.100.7';
const SERVER = '198.51.100.11';
const MAIL = [25, 465, 587].map((port) => ({ host: SERVER, port }));
const madeUpNow = async () => ({ ...(await networkNow()), home: ROUTER_OUTSIDE });

const say = (name: string, what: unknown): void =>
  console.info(`TRIAL ${name}: ${(typeof what === 'string' ? what : JSON.stringify(what ?? null)).replace(/\s*\n\s*/g, ' | ')}`);
const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;
const seconds = (ms: number): string => `${(ms / 1_000).toFixed(2)} s`;
const last = (text: string): string => text.trim().slice(-500);
const ended = ({ code, out, err }: Ran): string => `${code ?? 'did not end by itself'} ${last(err || out)}`.trim();
/** What the program writes as many lines is one here. */
const inOneLine = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return last(json);
  }
};

/** Ends the commands of a part that takes too long, so that none of them is still at work in the next one. */
let over = new AbortController();
/** The computer is taken away after an hour, and what has not been said by then is lost. */
const LAST = performance.now() + 50 * MINUTE;

function part(name: string, minutes: number, desk: () => Desk, what: () => Promise<void>): void {
  it(name, { timeout: (minutes + 5) * MINUTE }, async () => {
    const since = performance.now();
    const clock = setTimeout(() => over.abort(new Error('This part took too long.')), Math.max(1, Math.min(minutes * MINUTE, LAST - since)));
    try {
      if (since > LAST - MINUTE) throw new Error('There is no time left for this part.');
      await what();
    } catch (error) {
      say(`${name} BROKE`, String(error));
      throw error;
    } finally {
      clearTimeout(clock);
      over = new AbortController();
      say(`${name} took`, seconds(performance.now() - since));
      await desk().tidy();
    }
  });
}

/** One of several things in a part. The others are still tried when it breaks. */
async function step(name: string, what: () => Promise<unknown>): Promise<void> {
  try {
    await what();
  } catch (error) {
    over.signal.throwIfAborted();
    say(`${name} BROKE`, String(error));
    expect.soft(String(error), name).toBe('');
  }
}

const FILL = [
  'mkdir -p /work && cd /work && head -c 300000000 /dev/urandom > data && sha256sum data > sum && echo first > when',
  "printf '#!/bin/sh\\necho hi\\n' > /usr/local/bin/hi && chmod +x /usr/local/bin/hi && sync",
].join('\n');
const whole = (when: string): string => `${when} hi data: OK`;

type Desk = ReturnType<typeof deskAt>;
/** Everything that a part does with the program in one folder. */
function deskAt(dir: string) {
  const folder = vmFolder(dir);
  const states = path.join(folder.state, 'snapshots');
  const network = Object.fromEntries(['HTTPS_PROXY', 'SSL_CERT_FILE'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
  const msb = new Msb({ folder, network, lock: null });
  const place = vmPlace({
    machinesDir: dir, appDataDir: '/nowhere/data', repoDir: '/nowhere/app', network,
    logger: { warn: (event, details) => say(event, details) },
    // Else a disk that is nearly full makes the machines smaller.
    tests: { mail: MAIL, networkNow: madeUpNow, freeBytes: () => 100 * 1024 * MB },
  });

  /** The time has up to half a second in it for the last words of the program. The app waits for them as well. */
  const run = async (args: string[], signal?: AbortSignal, limitMs = 2 * MINUTE, by = msb): Promise<Ran> => {
    const ran = await by.run(args, { limitMs, signal: signal ? AbortSignal.any([over.signal, signal]) : over.signal });
    over.signal.throwIfAborted();
    return ran;
  };
  const must = (args: string[], limitMs = 2 * MINUTE): Promise<string> => msb.must(args, { limitMs, signal: over.signal });
  const room = (): number => {
    execFileSync('/bin/sync', process.platform === 'linux' ? ['-f', folder.state] : []);
    const { bavail, bsize } = fs.statfsSync(folder.state);
    return bavail * bsize;
  };
  const measured = async (args: string[], by = msb) => {
    const [free, since] = [room(), performance.now()];
    const ran = await run(args, undefined, 2 * MINUTE, by);
    const ms = performance.now() - since;
    return { ran, ms, said: { time: seconds(ms), took: mb(free - room()), ended: ended(ran) } };
  };

  const saveArgs = (state: string, ref: string): string[] => ['snap', 'create', state, '--sandbox', ref, '--name', 's', '-q'];
  const save = (state: string, ref: string, by = msb) => measured(saveArgs(state, ref), by);
  const machine = (ref: string, image = place.prepared()!.image) => ({ ref, image, size: SIZE });
  const backArgs = (state: string, ref: string, withDisk = false, image?: string): string[] => {
    const flags = flagsFor(machine(ref, image)).slice(1);
    if (!withDisk) flags.splice(flags.indexOf('--root-disk'), 2);
    return ['create', '--from-snapshot', state, '--checkpoint', 's', ...flags];
  };
  const back = (state: string, ref: string, withDisk = false) => measured(backArgs(state, ref, withDisk));
  /** Without `-q`, with which the program does not say why it refuses. */
  const drop = async (state: string): Promise<string[]> => [
    ended(await run(['snap', 'rm', state, '--checkpoint', 's', '--force'])),
    ended(await run(['snap', 'rm', state, '--all'])),
  ];
  const list = async (...state: string[]): Promise<unknown> => {
    const ran = await run(['snap', 'ls', ...state, '--format', 'json']);
    return ran.code === 0 ? inOneLine(ran.out) : ended(ran);
  };

  const inside = (ref: string, script: string, limitMs = 2 * MINUTE): Promise<string> =>
    must(['exec', '--no-stdin', ref, '--', 'bash', '-c', script], limitMs).then((out) => out.trim());
  const start = (ref: string): Promise<string> => must(['start', ref]);
  const off = (ref: string): Promise<void> => place.off(ref);
  /** What is in it, in one line. Also when something is missing. */
  const content = (ref: string): Promise<string> =>
    inside(ref, '{ cat /work/when; hi; cd /work; sha256sum -c sum; } 2>&1; true').then((out) => out.replace(/\s+/g, ' '));
  /** A machine that is on, with 300 MB in it that nobody can make smaller. */
  const make = async (name: string): Promise<string> => {
    const ref = await place.make({ id: `trial-${name}`, size: SIZE });
    await start(ref);
    await inside(ref, FILL);
    return ref;
  };

  const names = (): string[] => (fs.existsSync(states) ? fs.readdirSync(states).sort() : []);
  /** The large files, with how many names each has. One that has two is stored once. */
  const files = (top: string): string[] =>
    (fs.existsSync(top) ? fs.readdirSync(top, { recursive: true, encoding: 'utf8' }) : []).flatMap((name) => {
      const stat = fs.lstatSync(path.join(top, name), { throwIfNoEntry: false });
      return stat?.isFile() && stat.blocks * 512 > MB ? [`${name} ${mb(stat.blocks * 512)} x${stat.nlink}`] : [];
    });
  const layers = (ref: string): string[] => fs.readdirSync(machineDir(folder, ref)).filter((name) => /^upper.*\.(?:ext4|qcow2)$/.test(name));
  /** The processes that are machines of this trial, whatever the list of the program says. */
  const allProcesses = (): { pid: number; ref: string }[] =>
    execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 * MB }).split('\n').flatMap((line) => {
      const ref = line.includes(`${programFile(folder)} machine `) && / --name (vm-trial-\S+)/.exec(line)?.[1];
      return ref ? [{ pid: Number.parseInt(line, 10), ref }] : [];
    });
  const processes = (ref: string): number[] => allProcesses().filter((one) => one.ref === ref).map(({ pid }) => pid);

  /** What a save that was ended leaves. Nothing else that is hidden is touched. */
  const sweep = (): string[] => {
    const rests = names().filter((name) => !name.startsWith('.') || /^\.(?:capture|group-new)-/.test(name));
    for (const name of rests) fs.rmSync(path.join(states, name), { recursive: true, force: true });
    return rests;
  };
  const tidy = async (): Promise<void> => {
    const trouble = (what: string) => (error: unknown) => say(`tidying up, ${what}`, String(error));
    const refs = await place.list().then((all) => all.map(({ ref }) => ref), (error: unknown) => (trouble('the list')(error), []));
    for (const ref of refs) await place.remove(ref).catch(trouble(ref));
    for (const name of names().filter((one) => !one.startsWith('.'))) await drop(name).catch(trouble(name));
    try {
      if (!fs.existsSync(folder.state)) return;
      for (const { pid, ref } of allProcesses()) {
        say('tidying up, a machine that is on and that nobody knows', ref);
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // It has just ended.
        }
      }
      const rests = sweep();
      if (rests.length > 0) say('tidying up, deleted by hand', rests);
      for (const name of fs.readdirSync(path.join(folder.state, 'sandboxes')).filter((one) => one.startsWith('vm-trial-'))) {
        say('tidying up, a folder without a machine', name);
        await removeTree(machineDir(folder, name));
      }
    } catch (error) {
      trouble('the folders')(error);
    }
  };

  return {
    folder, states, msb, place, run, must, room, measured, saveArgs, save, machine, backArgs, back, drop, list,
    inside, start, off, content, make, names, files, layers, processes, sweep, tidy,
  };
}

/** What stands otherwise in what the program says about two machines. */
function differences(was: Record<string, unknown>, is: Record<string, unknown>): Record<string, unknown> {
  const other = Object.keys({ ...was, ...is }).filter((key) => JSON.stringify(was[key]) !== JSON.stringify(is[key]));
  return Object.fromEntries(other.map((key) => [key, { was: was[key], is: is[key] }]));
}

/** Whether the app takes this machine for its own. Without a size of the disk it cannot read what the program says. */
function judged(inspected: string, wanted: Parameters<typeof whatDiffers>[1], fillIn: boolean): string[] | string {
  try {
    const all = JSON.parse(inspected);
    for (const one of fillIn ? [all.config, all.active_config] : []) if (one) one.image.Oci.root_disk.size_mib ??= SIZE.diskGb * 1_024;
    return whatDiffers(JSON.stringify(all), wanted);
  } catch (error) {
    return String(error).replace(/\s+/g, ' ').slice(0, 400);
  }
}

const DOORS = ['192.168.77.1/80', '192.168.77.20/80', '100.100.1.2/80', '169.254.169.254/80', '2001:db8:77::20/80', `${SERVER}/25`, `${SERVER}/80`];

const WRITE_MANY = `
const fs = require('node:fs'), { randomBytes } = require('node:crypto');
const since = performance.now();
for (let d = 0; d < 200; d += 1) {
  const at = '/work/many/folder-' + d;
  fs.mkdirSync(at, { recursive: true });
  for (let f = 0; f < 100; f += 1) fs.writeFileSync(at + '/file-' + f + '.txt', randomBytes(7500).toString('base64'));
}
console.log(((performance.now() - since) / 1000).toFixed(2) + ' s');
process.exit(0);
`;
const HASH_MANY = `
const fs = require('node:fs'), path = require('node:path'), { createHash } = require('node:crypto');
const since = performance.now();
let files = 0, bytes = 0;
for (const entry of fs.readdirSync('/work/many', { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.parentPath.includes('/.git')) continue;
  const data = fs.readFileSync(path.join(entry.parentPath, entry.name));
  createHash('sha256').update(data).digest('hex');
  files += 1;
  bytes += data.length;
}
console.log(files + ' files, ' + bytes + ' bytes, ' + ((performance.now() - since) / 1000).toFixed(2) + ' s');
process.exit(0);
`;

describe.runIf(DIR && process.platform === 'linux')('saved states on Linux', () => {
  const desk = deskAt(DIR ?? '/nowhere');
  const { folder, states, place, run, must, room, saveArgs, save, machine, backArgs, back, drop, list, inside, start, off, content, make, names, files, layers, processes, sweep } = desk;
  const here = (): Desk => desk;

  beforeAll(async () => {
    say('0 computer', { system: os.release(), processors: os.availableParallelism(), memory: mb(os.totalmem()), virtualization: (await thisComputer()).virtualization });
    const since = performance.now();
    const { version, image } = await place.prepare();
    say('0 prepared', { version, image, time: seconds(performance.now() - since), counted: mb(await bytesOnDisk(folder.dir)), room: mb(room()) });
  }, 15 * MINUTE);
  afterAll(() => place.removeAll(), 5 * MINUTE);

  part('1 save while it is off', 4, here, async () => {
    const ref = await make('1');
    const isOn = await save('vm-trial-1-on', ref);
    say('1 saving while it is on', { ...isOn.said, left: names() });
    if (isOn.ran.code === 0) await drop('vm-trial-1-on');
    await off(ref);
    const one = await save('vm-trial-1-s1', ref);
    const at = path.join(states, 'vm-trial-1-s1');
    say('1 state with 300 MB', one.said);
    say('1 list of all', await list());
    say('1 list of one', await list('vm-trial-1-s1'));
    const look = await run(['snap', 'inspect', 'vm-trial-1-s1', '--checkpoint', 's']);
    say('1 look at it', look.out || ended(look));
    if (fs.existsSync(at)) {
      say('1 on the disk', {
        counted: mb(await bytesOnDisk(at)), du: execFileSync('/usr/bin/du', ['-sm', at], { encoding: 'utf8' }).split('\t')[0], files: files(at), names: fs.readdirSync(at),
      });
    }
    say('1 names beside it', names());
    say('1 files of the machine', { large: files(machineDir(folder, ref)), all: fs.readdirSync(machineDir(folder, ref)) });
    await start(ref);
    await inside(ref, 'head -c 400000000 /dev/urandom > /work/more; sync');
    await off(ref);
    const more = await save('vm-trial-1-s2', ref);
    say('1 state with 700 MB', more.said);
    expect.soft([one.ran.code, more.ran.code]).toEqual([0, 0]);
    expect.soft(layers(ref)).toEqual(['upper.ext4']);
    await start(ref);
    expect.soft(await content(ref)).toBe(whole('first'));
  });

  part('2 a second state under a name of its own', 3, here, async () => {
    const ref = await make('2');
    await off(ref);
    const one = await save('vm-trial-2-s1', ref);
    await start(ref);
    await inside(ref, 'echo second > /work/when; sync');
    const since = performance.now();
    // How the app asks first. What does not listen is ended hard after that.
    say('2 off politely', ended(await run(['stop', '-t', '1', ref])));
    await off(ref);
    const isOff = performance.now();
    const two = await save('vm-trial-2-s2', ref);
    const isSaved = performance.now();
    await start(ref);
    say('2 second state', { ...two.said, off: seconds(isOff - since), on: seconds(performance.now() - isSaved), all: seconds(performance.now() - since) });
    say('2 list of the second', await list('vm-trial-2-s2'));
    say('2 list of all', await list());
    say('2 layers of the machine', layers(ref));
    expect.soft([one.ran.code, two.ran.code]).toEqual([0, 0]);
    expect.soft(await content(ref)).toBe(whole('second'));
  });

  part('3 going back', 6, here, async () => {
    const first = await make('3');
    await off(first);
    const saved = await save('vm-trial-3-s', first);
    say('3 state', saved.said);
    await start(first);
    // What it goes back to is really the old one.
    await inside(first, 'echo second > /work/when; rm /work/data /usr/local/bin/hi; sync');
    for (const withDisk of [false, true]) {
      const name = `3 ${withDisk ? 'with' : 'without'} --root-disk`;
      await step(name, async () => {
        const ref = `vm-trial-3-b${Number(withDisk)}`;
        const went = await back('vm-trial-3-s', ref, withDisk);
        say(name, went.said);
        expect.soft(went.ran.code, name).toBe(0);
        if (went.ran.code !== 0) return;
        const look = (one: string): Promise<string> => must(['inspect', one, '--format', 'json']);
        const [was, is] = [await look(first), await look(ref)];
        const [before, after] = [JSON.parse(was).config, JSON.parse(is).config];
        say(`${name}, inspect differs in`, differences(before, after));
        say(`${name}, for the app as it is`, judged(is, machine(ref), false));
        say(`${name}, for the app with the size filled in`, judged(is, machine(ref), true));
        const holds = await content(ref);
        say(`${name}, content`, holds);
        say(`${name}, disk inside`, await inside(ref, 'df -BM --output=size,used,avail / | tail -1; nproc; free -m | sed -n 2p'));
        say(`${name}, files`, { layers: layers(ref), files: files(machineDir(folder, ref)), counted: mb(await place.bytes(ref)) });
        expect.soft(holds, name).toBe(whole('first'));
        expect.soft(after.manifest_digest, name).toBe(before.manifest_digest);
        expect.soft(judged(is, machine(ref), true), name).toEqual([]);
        const since = performance.now();
        await off(ref);
        const isOff = performance.now();
        await start(ref);
        say(`${name}, off and on again`, { off: seconds(isOff - since), on: seconds(performance.now() - isOff), content: await content(ref), differs: judged(await look(ref), machine(ref), true) });
        await off(ref);
      });
    }
  });

  part('4 the wall of one that went back', 6, here, async () => {
    const first = await make('4');
    await off(first);
    await save('vm-trial-4-s', first);
    await start(first);
    const ref = 'vm-trial-4-b';
    await must(backArgs('vm-trial-4-s', ref));
    const found = (lines: { to: string; found: string }[]): string[] => lines.map((line) => `${line.to} ${line.found}`);
    const wall = async (): Promise<string[]> => found(await tryWall({
      inside: (args) => must(['exec', '--no-stdin', ref, '--', NODE, ...args], MINUTE / 2), network: await madeUpNow(), mail: MAIL, waitMs: 5_000,
    }));
    const fresh = found((await place.checkWall()).lines);
    say('4 wall of a new one', fresh);
    const went = await wall();
    say('4 wall after going back', went);
    // Beside what the check of the app asks: which knocks have really arrived.
    const knocks = async (one: string): Promise<string[] | null> => {
      if (!KNOCKS) return null;
      const word = `knock-${one}-${Date.now()}-`;
      const all = DOORS.map((door, i) => `timeout 4 bash -c 'exec 3<>/dev/tcp/${door}; echo ${word}${i} >&3; read -t 2 <&3' &`);
      await inside(one, `{ ${all.join('\n')}\nwait; } 2> /dev/null; true`);
      await sleep(1_000);
      const arrived = fs.readFileSync(KNOCKS, 'utf8').split('\n');
      return DOORS.filter((_, i) => arrived.includes(`${word}${i}`));
    };
    const [old, now] = [await knocks(first), await knocks(ref)];
    say('4 knocks that arrived', { asked: DOORS, 'from a new one': old, 'after going back': now });
    await off(ref);
    await start(ref);
    const again = await wall();
    say('4 wall after going back, off and on', again);
    expect.soft(went).toEqual(fresh);
    expect.soft(again).toEqual(fresh);
    expect.soft(now).toEqual(old);
    if (KNOCKS) expect.soft(now).toEqual([`${SERVER}/80`]);
  });

  part('5 a state of one that was ended hard while it wrote', 5, here, async () => {
    const ref = await make('5');
    await inside(ref, "echo kept > /work/kept; sync; setsid bash -c 'while :; do head -c 5000000 /dev/urandom > /work/noise; sync; done' < /dev/null > /dev/null 2>&1 & sleep 2");
    say('5 what writes', await inside(ref, 'stat -c %y /work/noise; sleep 1; stat -c %y /work/noise'));
    say('5 ended hard', ended(await run(['stop', '--force', ref])));
    const hard = await save('vm-trial-5-s', ref);
    say('5 saving after that', hard.said);
    expect.soft(hard.ran.code).toBe(0);
    const looks = (one: string): Promise<string> =>
      inside(one, '{ cat /work/kept; dmesg | grep -iE "ext4|recover|corrupt|i/o error" | tail -4; touch /work/writes && echo writes; } 2>&1; true');
    for (const withDisk of hard.ran.code === 0 ? [false, true] : []) {
      const name = `5 going back ${withDisk ? 'with' : 'without'} --root-disk`;
      await step(name, async () => {
        const one = `vm-trial-5-b${Number(withDisk)}`;
        const went = await back('vm-trial-5-s', one, withDisk);
        say(name, went.said);
        expect.soft(went.ran.code, name).toBe(0);
        if (went.ran.code !== 0) return;
        const is = await content(one);
        say(`${name}, inside`, { is, looks: await looks(one) });
        expect.soft(is, name).toBe(whole('first'));
        await off(one);
      });
    }
    await start(ref);
    const is = await content(ref);
    say('5 the old one', { is, looks: await looks(ref) });
    expect.soft(is).toBe(whole('first'));
  });

  part('6 the oldest state goes first', 6, here, async () => {
    const first = await make('6');
    await off(first);
    await save('vm-trial-6-s1', first);
    const early = 'vm-trial-6-b1';
    await must(backArgs('vm-trial-6-s1', early));
    await start(first);
    await inside(first, 'echo second > /work/when; sync');
    await off(first);
    await save('vm-trial-6-s2', first);
    say('6 without --force', ended(await run(['snap', 'rm', 'vm-trial-6-s1', '--checkpoint', 's'])));
    const free = room();
    say('6 with --force, then the empty group', await drop('vm-trial-6-s1'));
    say('6 after that', { room: mb(room() - free), names: names(), list: await list() });
    expect.soft(names()).not.toContain('vm-trial-6-s1');
    await step('6 the one made from the deleted state', async () => {
      await off(early);
      await start(early);
      const is = await content(early);
      say('6 the one made from the deleted state', is);
      expect.soft(is).toBe(whole('first'));
      await off(early);
      const next = await save('vm-trial-6-s3', early);
      say('6 its own state', next.said);
      expect.soft(next.ran.code).toBe(0);
    });
    await step('6 back to the newer state', async () => {
      const went = await back('vm-trial-6-s2', 'vm-trial-6-b2');
      const is = went.ran.code === 0 ? await content('vm-trial-6-b2') : null;
      say('6 back to the newer state', { ...went.said, is });
      expect.soft(is).toBe(whole('second'));
      await off('vm-trial-6-b2');
    });
    await step('6 back when the first machine is deleted', async () => {
      const before = room();
      await place.remove(first);
      say('6 the first machine is deleted', { room: mb(room() - before), list: await list() });
      const went = await back('vm-trial-6-s2', 'vm-trial-6-b3');
      const is = went.ran.code === 0 ? await content('vm-trial-6-b3') : null;
      say('6 back when the first machine is deleted', { ...went.said, is });
      expect.soft(is).toBe(whole('second'));
    });
  });

  part('7 saving is ended in the middle', 9, here, async () => {
    const ref = await make('7');
    await off(ref);
    const { ms, said } = await save('vm-trial-7-s', ref);
    say('7 a whole one', said);
    await drop('vm-trial-7-s');
    const before = { names: names(), machine: fs.readdirSync(machineDir(folder, ref)) };
    say('7 names before', before);
    /** All data is there, and it only has to be made known. */
    const isWritten = (): boolean => names().some((name) => name.startsWith('.capture-') && fs.readdirSync(path.join(states, name)).some((one) => !one.startsWith('.')));
    const moments = [
      ...[0.02, 0.1, 0.4, 0.7, 0.9].map((share) => ({ name: `after ${Math.round(ms * share)} ms`, wait: ms * share, written: false })),
      ...[0, 5, 10, 20, 40, 80, 160].map((wait) => ({ name: `${wait} ms after all was written`, wait, written: true })),
    ];
    for (const [i, moment] of moments.entries()) {
      await step(`7 ${moment.name}`, async () => {
        const state = `vm-trial-7-k${i}`;
        const stop = new AbortController();
        let isOver = false;
        const since = performance.now();
        const at: Record<string, string> = {};
        const saving = run(saveArgs(state, ref), stop.signal).finally(() => (isOver = true));
        const ending = (async () => {
          // Between two looks the program may take one of them away.
          for (let seen = !moment.written; !seen && !isOver; await sleep(1)) {
            try {
              seen = isWritten();
              if (seen) at.written = seconds(performance.now() - since);
            } catch {
              // Then at the next look.
            }
          }
          if (moment.wait > 0) await sleep(moment.wait);
          at.ended = seconds(performance.now() - since);
          stop.abort();
        })();
        const ran = await saving;
        at.over = seconds(performance.now() - since);
        await ending;
        const group = path.join(states, state);
        const fresh = (): string[] => names().filter((name) => !before.names.includes(name));
        // The program tidies up a little itself as soon as it is asked for anything.
        const [left, inGroup] = [fresh(), fs.existsSync(group) ? fs.readdirSync(group) : null];
        const known = await list();
        say(`7 ${moment.name}`, {
          ended: ended(ran), at, names: left, 'in the group': inGroup, 'names after the list': fresh(),
          machine: fs.readdirSync(machineDir(folder, ref)).filter((name) => !before.machine.includes(name)), known, 'list of it': await list(state),
        });
        if (Array.isArray(known) && known.some((one) => one.name === state && one.count > 0)) {
          const went = await back(state, `vm-trial-7-b${i}`);
          say(`7 ${moment.name}, back from it`, { ...went.said, is: went.ran.code === 0 ? await content(`vm-trial-7-b${i}`) : null });
          await place.remove(`vm-trial-7-b${i}`);
        }
        say(`7 ${moment.name}, tidied by the program`, { said: await drop(state), names: fresh() });
        say(`7 ${moment.name}, tidied by hand`, { deleted: sweep(), known: await list() });
        await start(ref);
        const is = await content(ref);
        say(`7 ${moment.name}, the machine`, is);
        expect.soft(is, moment.name).toBe(whole('first'));
        await off(ref);
      });
    }
    await off(ref);
    const end = await save('vm-trial-7-end', ref);
    const went = await back('vm-trial-7-end', 'vm-trial-7-last');
    const is = went.ran.code === 0 ? await content('vm-trial-7-last') : null;
    say('7 a whole one at the end', { saving: end.said, back: went.said, is, names: names() });
    expect.soft(is).toBe(whole('first'));
  });

  part('7b going back is ended in the middle', 5, here, async () => {
    const first = await make('7b');
    await off(first);
    await save('vm-trial-7b-s', first);
    for (const after of [30, 100, 200, 350, 500, 800]) {
      const name = `7b after ${after} ms`;
      await step(name, async () => {
        const ref = `vm-trial-7b-k${after}`;
        const stop = new AbortController();
        const clock = setTimeout(() => stop.abort(), after);
        const ran = await run(backArgs('vm-trial-7b-s', ref), stop.signal);
        clearTimeout(clock);
        const at = machineDir(folder, ref);
        const look = async () => ({
          list: (await place.list()).filter((one) => one.ref === ref), folder: fs.existsSync(at) ? fs.readdirSync(at) : null, processes: processes(ref).length,
        });
        say(name, { ended: ended(ran), ...(await look()) });
        const removed = await place.remove(ref).then(() => 'deleted', String);
        // Whatever is just ending may do so.
        await sleep(1_000);
        const left = await look();
        say(`${name}, deleted by the app`, { removed, ...left });
        expect.soft(left, name).toEqual({ list: [], folder: null, processes: 0 });
      });
    }
    const went = await back('vm-trial-7b-s', 'vm-trial-7b-last');
    const is = went.ran.code === 0 ? await content('vm-trial-7b-last') : null;
    say('7b a whole one at the end', { ...went.said, is, names: names() });
    expect.soft(is).toBe(whole('first'));
  });

  describe('on a small disk', () => {
    const small = deskAt(SMALL ?? '/nowhere/small');
    afterAll(async () => {
      if (SMALL) await small.place.removeAll();
    }, 5 * MINUTE);

    part('8 no room', 10, () => small, async () => {
      if (!SMALL) return say('8 no room', 'There is no small disk here, so this was not tried.');
      await small.place.prepare(undefined, over.signal);
      say('8 the small disk', { room: mb(small.room()) });
      const old = await small.make('8');
      await small.off(old);
      const plain = await small.save('vm-trial-8-s1', old);
      // One that went back and then got something new. This part of it is copied each time.
      const second = 'vm-trial-8-b';
      await small.must(small.backArgs('vm-trial-8-s1', second));
      await small.inside(second, 'head -c 250000000 /dev/urandom > /work/more; sync');
      await small.off(second);
      const deep = await small.save('vm-trial-8-s2', second);
      say('8 two states', { plain: plain.said, deep: deep.said, files: small.files(small.states), room: mb(small.room()) });

      const full = path.join(path.dirname(small.folder.dir), 'full');
      // The whole of the small disk must be taken up again after each try, since some of it may have come free.
      const fill = (leave: number): void => {
        fs.rmSync(full, { force: true });
        execFileSync('/usr/bin/fallocate', ['-l', String(Math.floor(Math.max(MB, small.room() - leave))), full]);
      };
      const refs = (): Promise<string[] | null> =>
        small.place.list().then((all) => all.map(({ ref }) => ref), (error: unknown) => (say('8 the list of the machines', String(error)), null));
      for (const leave of [100, 1]) {
        const name = `with ${leave} MB left`;
        const tryIt = async (what: string, args: string[], ref?: string): Promise<void> =>
          step(`${what} ${name}`, async () => {
            fill(leave * MB);
            const before = { names: small.names() };
            const tried = await small.measured(args);
            say(`${what} ${name}`, { ...tried.said, names: small.names().filter((one) => !before.names.includes(one)), refs: await refs(), room: mb(small.room()) });
            if (!ref) return;
            if (tried.ran.code === 0) say(`${what} ${name}, inside`, await small.content(ref).catch(String));
            const at = machineDir(small.folder, ref);
            const left = fs.existsSync(at) ? fs.readdirSync(at) : null;
            const removed = await small.place.remove(ref).then(() => 'deleted', String);
            say(`${what} ${name}, deleted by the app`, { left, removed, 'still there': fs.existsSync(at), refs: await refs(), processes: small.processes(ref).length });
          });
        await tryIt('8 saving', small.saveArgs(`vm-trial-8-n${leave}`, old));
        say(`8 saving ${name}, tidied`, { said: await small.drop(`vm-trial-8-n${leave}`), names: small.names() });
        await tryIt('8b back to the plain state', small.backArgs('vm-trial-8-s1', `vm-trial-8-p${leave}`), `vm-trial-8-p${leave}`);
        await tryIt('8b back to the state with 250 MB of its own', small.backArgs('vm-trial-8-s2', `vm-trial-8-d${leave}`), `vm-trial-8-d${leave}`);
        await step(`8b the old machine ${name}`, async () => {
          fill(leave * MB);
          const started = await small.run(['start', old]);
          say(`8b the old machine ${name}`, { started: ended(started), is: started.code === 0 ? await small.content(old).catch(String) : null });
          await small.off(old);
        });
      }
      await step('8b deleting a state while the disk is full', async () => {
        fill(MB);
        const before = small.room();
        say('8b deleting a state while the disk is full', { said: await small.drop('vm-trial-8-s2'), room: mb(small.room() - before), names: small.names() });
      });
      fs.rmSync(full, { force: true });
      await small.start(old);
      const is = await small.content(old);
      await small.off(old);
      const next = await small.save('vm-trial-8-s3', old);
      const went = await small.back('vm-trial-8-s3', 'vm-trial-8-last');
      const isBack = went.ran.code === 0 ? await small.content('vm-trial-8-last') : null;
      say('8b with room again', { is, saving: next.said, back: went.said, isBack, names: small.names() });
      expect.soft([is, isBack]).toEqual([whole('first'), whole('first')]);
    });
  });

  part('9 twelve times back in a row', 7, here, async () => {
    const first = await make('9');
    const reads = async (ref: string): Promise<string> => {
      await off(ref);
      await start(ref);
      return inside(ref, 'TIMEFORMAT=%R; { time sha256sum /work/data > /dev/null; } 2>&1');
    };
    say('9 seconds to read 300 MB at the beginning', await reads(first));
    await off(first);
    let from = 'vm-trial-9-s0';
    say('9 first state', (await save(from, first)).said);
    let rounds = 0;
    for (let i = 1; i <= 12; i += 1) {
      const ref = `vm-trial-9-b${i}`;
      const went = await back(from, ref);
      if (went.ran.code !== 0) {
        say(`9 round ${i}`, { back: went.said });
        break;
      }
      // The same file each time, so that whatever grows is what nobody needs any more.
      await inside(ref, `echo ${i} > /work/when; head -c 20000000 /dev/urandom > /work/round; sync`);
      await off(ref);
      const to = `vm-trial-9-s${i}`;
      const next = await save(to, ref);
      say(`9 round ${i}`, { back: went.said, save: next.said, layers: layers(ref).length, state: fs.existsSync(path.join(states, to)) ? mb(await bytesOnDisk(path.join(states, to))) : null });
      if (next.ran.code !== 0) break;
      const dropped = await drop(from);
      if (dropped.some((said) => !said.startsWith('0'))) say(`9 round ${i}, deleting the last state`, dropped);
      await place.remove(ref);
      from = to;
      rounds = i;
    }
    const end = await back(from, 'vm-trial-9-end');
    const is = end.ran.code === 0 ? await content('vm-trial-9-end') : null;
    say('9 at the end', { ...end.said, is, layers: end.ran.code === 0 ? layers('vm-trial-9-end') : null, room: mb(room()) });
    if (is) say('9 seconds to read 300 MB at the end', await reads('vm-trial-9-end'));
    expect.soft(rounds).toBe(12);
    expect.soft(is).toBe(whole('12'));
  });

  part('11 many small files', 12, here, async () => {
    const ref = await place.make({ id: 'trial-11', size: SIZE });
    await start(ref);
    const node = async (code: string): Promise<string> => (await must(['exec', '--no-stdin', ref, '--', NODE, '-e', code], 5 * MINUTE)).trim();
    const timed = async (name: string, script: string): Promise<void> => {
      const since = performance.now();
      const ran = await run(['exec', '--no-stdin', ref, '--', 'bash', '-c', script], undefined, 5 * MINUTE);
      say(`11 ${name}`, `${seconds(performance.now() - since)}, ended with ${ended(ran)}`);
      expect.soft(ran.code, name).toBe(0);
    };
    say('11 writing 20,000 files of 10 KB', await node(WRITE_MANY));
    await timed('until they are on the disk', 'sync');
    say('11 hashes', await node(HASH_MANY));
    await off(ref);
    await start(ref);
    say('11 hashes right after waking', await node(HASH_MANY));
    say('11 versions', await inside(ref, 'node -v; git --version'));
    const git = 'cd /work/many && git -c user.name=Workspace -c user.email=workspace@localhost';
    await timed('git init and add', `cd /work/many && git init -q -b main && git add -A`);
    await timed('git commit', `${git} commit -q -m first`);
    await timed('git status', `${git} status --porcelain | wc -l`);
    await timed('git add and commit after 100 changes', `cd /work/many && for f in folder-7/*; do echo more >> "$f"; done; ${git} add -A && ${git} commit -q -m second`);
    say('11 size', await inside(ref, 'sync; du -sm /work/many/.git /work/many; git -C /work/many count-objects -v; df -BM --output=used / | tail -1; df --output=iused,iavail / | tail -1'));
    await step('11 a state of it', async () => {
      await off(ref);
      const one = await save('vm-trial-11-s', ref);
      const went = await back('vm-trial-11-s', 'vm-trial-11-b');
      say('11 a state of it', { save: one.said, back: went.said });
      const out = await must(['exec', '--no-stdin', 'vm-trial-11-b', '--', NODE, '-e', HASH_MANY], 5 * MINUTE);
      say('11 hashes right after going back', out);
    });
  });
});

/** The Macs of GitHub cannot start a machine, but one that did not start lies there switched off, and perhaps that can be saved. */
describe.runIf(DIR && process.platform === 'darwin')('saved states on a Mac', () => {
  const desk = deskAt(DIR ?? '/nowhere');
  const { folder, states, run, room, save, backArgs, measured, drop, list, files, names } = desk;
  afterAll(() => removeFolder(folder), 5 * MINUTE);

  it('10 what a state costs on a disk that can share', { timeout: 20 * MINUTE }, async () => {
    const tried: string[] = [];
    const attempt = async (by: Msb, image: string): Promise<{ hasInternet: boolean }> => {
      const nr = tried.push(tried.length === 0 ? 'in the lock' : 'without the lock');
      const name = `10 ${tried.at(-1)}`;
      const ref = `vm-trial-10-${nr}`;
      const made = [`${ref}-s1`, `${ref}-s2`];
      try {
        const flags = flagsFor({ ref, image, size: SIZE });
        say(`${name}, making`, ended(await run(['create', ...flags], undefined, 2 * MINUTE, by)));
        say(`${name}, what is there`, { list: inOneLine((await run(['ls', '--format', 'json'], undefined, MINUTE, by)).out), files: fs.readdirSync(machineDir(folder, ref)) });
        const file = fs.openSync(path.join(machineDir(folder, ref), 'upper.ext4'), 'r+');
        try {
          // Pieces of 100 MB, each in a part of the disk where Linux keeps nothing about the disk itself.
          const write = (group: number): void => void fs.writeSync(file, Buffer.alloc(100 * MB, `${group} ${Math.random()}`), 0, 100 * MB, group * 128 * MB + 4 * MB);
          for (const group of [4, 6, 8, 10, 12, 14, 18, 20, 22, 24]) write(group);
          fs.fsyncSync(file);
          for (const state of made) {
            const one = await save(state, ref, by);
            const at = path.join(states, state);
            say(`${name}, a state of 1000 MB`, { ...one.said, counted: fs.existsSync(at) ? mb(await bytesOnDisk(at)) : null, files: files(at) });
            // The machine goes on, and only what is written anew is to be stored twice.
            const free = room();
            write(4);
            fs.fsyncSync(file);
            say(`${name}, 100 MB written anew after that`, mb(free - room()));
          }
        } finally {
          fs.closeSync(file);
        }
        say(`${name}, list`, { all: await list(), files: files(machineDir(folder, ref)) });
        // It does not start either, but its disk is made before.
        say(`${name}, going back`, { ...(await measured(backArgs(made[0]!, `${ref}-b`, false, image), by)).said, files: files(machineDir(folder, `${ref}-b`)) });
      } catch (error) {
        say(`${name} BROKE`, String(error));
      }
      for (const one of [ref, `${ref}-b`]) {
        await run(['stop', '--force', one], undefined, MINUTE, by);
        say(`${name}, deleting ${one}`, ended(await run(['rm', one], undefined, MINUTE, by)));
      }
      for (const state of made) say(`${name}, deleting ${state}`, await drop(state));
      say(`${name}, left`, { names: names(), room: mb(room()) });
      // So that it is tried without the lock as well.
      throw new Error('only the numbers');
    };
    const system = systemOf(await thisComputer())!;
    await expect(prepare({ folder, lock: { appDataDir: '/nowhere/data', repoDir: fs.realpathSync('.') }, system, tryOne: attempt })).rejects.toMatchObject({ why: 'does_not_start' });
    expect(tried).toHaveLength(2);
  });
});
