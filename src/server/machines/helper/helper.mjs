// The helper runs inside the machine, usually as root, and does there what the app asks for. The app hands over this whole
// text each time it opens a line (`start.ts`), so nothing is installed and nothing has to be updated.
//
// One request a line comes in and one answer a line goes out, as JSON: {"id":7,"do":"run",...} and {"id":7,"ok":{...}}, or
// {"id":7,"no":"not_found"}. It opens no port and holds no key. Whoever is root here can replace it, so the app believes
// nothing of what it says: see `line.ts`. It only has to keep things tidy.
import { spawn, spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';

const TITLE = 'ai-collab helper';
// Otherwise everybody who looks at the list of programs here would get this whole text.
process.title = TITLE;

const BASH = '/bin/bash';
const MARK = 'AI_COLLAB_JOB';
/** Kept in memory of the beginning and of the end of an output. Both hold more characters than the app wants to see. */
const KEPT_BYTES = 32 * 1024;
/** Ended jobs that can still be looked at. */
const ENDED_KEPT = 300;
/** A request with the largest text there may be, every character of it written as six. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** In one answer about folders. The app takes no line that is much longer. */
const MAX_LIST_BYTES = 300_000;
/** With more names than this, those of a folder are kept from one answer to the next. */
const LARGE_FOLDER = 10_000;
/** When a command has ended but something it started still holds its output, this much silence is the end. */
const OUTPUT_QUIET_MS = 150;
const OUTPUT_LATEST_MS = 1_500;
/** When nothing it started is left, only a computer that is too busy keeps back the rest. */
const OUTPUT_LATE_MS = 15_000;
/** Ending is quick. What has not gone after this long cannot be ended from in here. */
const KILL_MS = 5_000;
/** Before the app has said how long it may be silent. */
const FIRST_QUIET_MS = 60_000;
/** How often the silence of the app is looked at. */
const LOOKS = 18;

let folder = '';
/** Whether whoever works in it can only be one of ours. */
let isOurs = false;
let outputs = '';
let limits = {};
/** By their name. The app chooses the names. */
const jobs = new Map();
/** Of outputs that are still being written. */
const openOutputs = new Set();

/** Something that cannot be done, as one of the codes that the app knows. */
class No extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const CODES = {
  not_found: ['ENOENT', 'ENOTDIR'], is_folder: ['EISDIR'], link: ['ELOOP'], not_a_file: ['ENXIO', 'ENOTSUP', 'EOPNOTSUPP'],
  not_allowed: ['EACCES', 'EPERM', 'EROFS', 'ETXTBSY'], full: ['ENOSPC', 'EDQUOT'],
};
const codeOf = (error) =>
  error instanceof No ? error.code : (Object.keys(CODES).find((code) => CODES[code].includes(error?.code)) ?? 'failed');

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const quietly = (work, otherwise) => {
  try {
    return work();
  } catch {
    return otherwise;
  }
};

/** Every process that a command starts, and what they start, held together: by a control group where Linux lets us make one. */
class Groups {
  /** Of this helper. Those of its jobs are in it. */
  base = null;
  swept = Promise.resolve();

  constructor() {
    if (process.env.AI_COLLAB_GROUPS === 'no') return;
    for (const parent of Groups.parents()) {
      const base = path.join(parent, `ai-collab-${process.pid}`);
      try {
        fs.mkdirSync(base);
      } catch {
        continue;
      }
      if (Groups.works(path.join(base, 'try'))) {
        this.base = base;
        break;
      }
      Groups.remove(base);
    }
    if (this.base) this.swept = Groups.sweep(path.dirname(this.base));
  }

  /** Where one could be made: below our own, so that whoever ends us ends them too, or at the top. */
  static parents() {
    const mount = quietly(() => fs.readFileSync('/proc/self/mountinfo', 'utf8'), '')
      .split('\n').map((line) => line.split(' ')).find((parts) => parts[parts.indexOf('-') + 1] === 'cgroup2')?.[4];
    if (!mount) return [];
    const own = /^0::(\/.*)$/m.exec(quietly(() => fs.readFileSync('/proc/self/cgroup', 'utf8'), ''))?.[1] ?? '/';
    return own === '/' || own.includes('..') ? [mount] : [path.join(mount, own), mount];
  }

  static works(dir) {
    if (!quietly(() => (fs.mkdirSync(dir), fs.existsSync(path.join(dir, 'cgroup.kill'))), false)) return false;
    const { status } = spawnSync('/bin/sh', ['-c', 'echo 0 > "$1"', 'sh', path.join(dir, 'cgroup.procs')], { stdio: 'ignore' });
    Groups.remove(dir);
    return status === 0;
  }

  static isEmpty(dir) {
    return quietly(() => /^populated 0$/m.test(fs.readFileSync(path.join(dir, 'cgroup.events'), 'utf8')), true);
  }

  /** What runs in one. Whatever a command has put into one below it has no name here, and counts as well. */
  static names(dir) {
    const own = namesOf(quietly(() => fs.readFileSync(path.join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean), []));
    const isBelow = (entry) => entry.isDirectory() && !Groups.isEmpty(path.join(dir, entry.name));
    return [...own, ...quietly(() => fs.readdirSync(dir, { withFileTypes: true }), []).filter(isBelow).map(() => '')];
  }

  /** What a command has made below its own goes first. */
  static remove(dir) {
    const inside = quietly(() => fs.readdirSync(dir, { withFileTypes: true }), []);
    for (const entry of inside) if (entry.isDirectory()) Groups.remove(path.join(dir, entry.name));
    quietly(() => fs.rmdirSync(dir));
  }

  static async end(dir) {
    const until = performance.now() + KILL_MS;
    quietly(() => fs.writeFileSync(path.join(dir, 'cgroup.kill'), '1'));
    for (let wait = 1; !Groups.isEmpty(dir); wait = Math.min(wait * 2, 50)) {
      if (performance.now() > until) return quietly(() => fs.readFileSync(path.join(dir, 'cgroup.procs'), 'utf8').split('\n').length - 1, 0) || 1;
      await sleep(wait);
    }
    Groups.remove(dir);
    return 0;
  }

  /** What helpers left behind that were ended themselves. */
  static async sweep(parent) {
    const isLeft = (name) => {
      const pid = /^ai-collab-(\d+)$/.exec(name)?.[1];
      return pid && !quietly(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'), '').startsWith(TITLE);
    };
    const left = quietly(() => fs.readdirSync(parent), []).filter(isLeft);
    await Promise.all(left.map((name) => Groups.end(path.join(parent, name))));
  }

  make(id) {
    if (!this.base) return null;
    const dir = path.join(this.base, id);
    return quietly(() => (fs.mkdirSync(dir), dir), null);
  }
}

const hasFiles = fs.existsSync('/proc/self/stat');
const numbers = () => fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
/** Who has gone meanwhile has no name, and does not count any more. */
const namesOf = (pids) => pids.map((pid) => quietly(() => fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(), null)).filter((name) => name !== null);
/** What Linux says about a process, or null when it has ended. */
function lineOf(pid) {
  const stat = quietly(() => fs.readFileSync(`/proc/${pid}/stat`, 'latin1'), '');
  // The name of the program stands in brackets and may hold any character.
  const [state, parent, group, , terminal] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return !stat || state === 'Z' ? null : { pid: Number(pid), parent: Number(parent), group: Number(group), hasTerminal: terminal !== '0' };
}

/**
 * The next best way, for macOS and for a Linux where we may not make groups. A process belongs to a job by the mark in its
 * variables, by its process group, or because one of the job started it. What has shaken all that off but still works in the
 * folder is ended together with the last job, unless it has a terminal: no job has one, but the shell of the owner does.
 * A process that also leaves the folder gets away.
 */
const marks = {
  of: (id) => `${folder}|${id}`,

  /** What runs on this computer. Linux has it in files, macOS has programs for it. */
  running() {
    if (hasFiles) return numbers().flatMap((pid) => {
      const one = lineOf(pid);
      if (!one) return [];
      const at = quietly(() => fs.readlinkSync(`/proc/${pid}/cwd`), '');
      const text = quietly(() => fs.readFileSync(`/proc/${pid}/environ`, 'utf8'), '').replaceAll('\0', ' ');
      return [{ ...one, at, text: ` ${text} ` }];
    });
    const found = new Map();
    const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout ?? '';
    const columns = ['pid=', 'ppid=', 'pgid=', 'stat=', 'tty=', 'command='].flatMap((column) => ['-o', column]);
    for (const line of run('/bin/ps', ['-axEww', ...columns]).split('\n')) {
      const [, pid, parent, group, state, terminal, rest] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s?(.*)$/.exec(line) ?? [];
      if (!pid || state.startsWith('Z')) continue;
      const hasTerminal = !terminal.startsWith('?');
      found.set(pid, { pid: Number(pid), parent: Number(parent), group: Number(group), hasTerminal, at: '', text: ` ${rest} ` });
    }
    let last;
    for (const line of run('/usr/sbin/lsof', ['-w', '-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn']).split('\n')) {
      if (line.startsWith('p')) last = found.get(line.slice(1));
      else if (line.startsWith('n') && last) last.at = line.slice(1);
    }
    return [...found.values()];
  },

  /** One that has ended still counts for the system until its parent has looked at it. macOS does that at once. */
  hasGroup(leader) {
    if (!quietly(() => process.kill(-leader, 0), false)) return false;
    return !hasFiles || numbers().some((pid) => lineOf(pid)?.group === leader);
  },

  /** What runs in the process group of a job. Whoever has left it is not found, so this holds only for a short time. */
  names(leader) {
    if (hasFiles) return namesOf(numbers().filter((pid) => lineOf(pid)?.group === leader));
    const { stdout } = spawnSync('/bin/ps', ['-ax', '-o', 'pgid=', '-o', 'stat=', '-o', 'comm='], { encoding: 'utf8' });
    const all = (stdout ?? '').split('\n').map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? []);
    const found = all.filter(([, group, state]) => Number(group) === leader && !state.startsWith('Z'));
    // macOS puts the name of one that is just ending into brackets.
    return found.map(([, , , name]) => path.basename(name.replace(/^\((.*)\)$/, '$1')));
  },

  /** Of one job, or without one of all of them, also of those of an earlier helper. */
  members(job) {
    // Nobody has said hello yet, so nothing here is ours.
    if (!folder) return [];
    const all = marks.running();
    const parentOf = new Map(all.map(({ pid, parent }) => [pid, parent]));
    const own = new Set();
    for (let pid = process.pid; pid && !own.has(pid); pid = parentOf.get(pid)) own.add(pid);
    const isLast = !job || [...jobs.values()].every((other) => other === job || !(other.state === 'running' || other.hasRest()));
    const groups = new Set((job ? [job] : [...jobs.values()]).map((one) => one.leader).filter(Boolean));
    const mark = ` ${MARK}=${job ? `${marks.of(job.id)} ` : marks.of('')}`;
    const isInside = ({ at, hasTerminal }) => isOurs && !hasTerminal && (at === folder || at.startsWith(`${folder}/`));
    const found = new Set();
    const isMeant = (one) => groups.has(one.group) || one.text.includes(mark) || (isLast && isInside(one)) || found.has(one.parent);
    // Whoever has started this helper has started others too, so none of them may be the first to be found.
    for (let before = -1; before !== found.size; ) {
      before = found.size;
      for (const one of all) if (!own.has(one.pid) && isMeant(one)) found.add(one.pid);
    }
    return [...found];
  },

  /** Looks again until nobody is left, because a process may start another one while it is being ended. */
  async end(job) {
    const until = performance.now() + KILL_MS;
    for (let wait = 2; ; wait = Math.min(wait * 2, 100)) {
      const found = marks.members(job);
      if (found.length === 0 || performance.now() > until) return found.length;
      for (const pid of found) quietly(() => process.kill(pid, 'SIGKILL'));
      await sleep(wait);
    }
  },
};

/** What a command says: its beginning, its end, and in a file everything, up to a limit. A short one gets no file. */
class Output {
  bytes = 0;
  hasFile = false;
  beginning = [];
  end = [];
  beginningBytes = 0;
  endBytes = 0;
  written = 0;
  fd = null;
  isShort = true;

  constructor(name) {
    this.name = name;
    this.file = path.join(outputs, name);
  }

  add(chunk) {
    this.bytes += chunk.length;
    if (this.isShort && this.bytes > limits.headChars + limits.tailChars) this.open();
    this.store(chunk);
    if (this.beginningBytes < KEPT_BYTES) {
      const part = chunk.subarray(0, KEPT_BYTES - this.beginningBytes);
      this.beginning.push(part);
      this.beginningBytes += part.length;
    }
    this.end.push(chunk);
    this.endBytes += chunk.length;
    while (this.endBytes - this.end[0].length >= KEPT_BYTES) this.endBytes -= this.end.shift().length;
  }

  open() {
    this.isShort = false;
    try {
      if (openOutputs.size >= limits.outputsBytes / limits.outputBytes) throw new No('full');
      tidyOutputs();
      this.fd = fs.openSync(this.file, 'w', 0o644);
      this.hasFile = true;
      openOutputs.add(this.name);
      for (const part of this.beginning) this.store(part);
    } catch {
      this.lose();
    }
  }

  /** Leaves room for the end. */
  store(chunk) {
    if (this.fd === null) return;
    const room = limits.outputBytes - KEPT_BYTES - 200 - this.written;
    if (room <= 0) return;
    this.write(chunk.subarray(0, room));
  }

  write(data) {
    try {
      for (let at = 0; at < data.length; ) at += fs.writeSync(this.fd, data, at);
      this.written += data.length;
    } catch {
      this.lose();
    }
  }

  /** Mostly because the disk is full, and then half of an output only takes room away. */
  lose() {
    this.hasFile = false;
    if (this.fd !== null) quietly(() => fs.closeSync(this.fd));
    this.fd = null;
    openOutputs.delete(this.name);
    quietly(() => fs.rmSync(this.file, { force: true }));
  }

  /** Nothing will come any more. */
  close() {
    const missing = this.bytes - this.written;
    if (this.fd !== null && missing > 0) {
      const end = Buffer.concat(this.end).subarray(-Math.min(missing, KEPT_BYTES));
      if (missing > end.length) this.write(Buffer.from(`\n[${missing - end.length} bytes were left out here]\n`));
      if (this.fd !== null) this.write(end);
    }
    if (this.fd !== null) quietly(() => fs.closeSync(this.fd));
    this.fd = null;
    openOutputs.delete(this.name);
  }

  /** The first and the last characters, and whether that is all of it. */
  shown() {
    const { headChars, tailChars } = limits;
    const beginning = new StringDecoder('utf8').write(Buffer.concat(this.beginning));
    if (this.bytes <= KEPT_BYTES && beginning.length <= headChars + tailChars) return { head: beginning, tail: '', isWhole: true };
    let end = Buffer.concat(this.end);
    let start = 0;
    while (start < 4 && (end[start] & 0xc0) === 0x80) start += 1;
    const last = new StringDecoder('utf8').write(end.subarray(start));
    return { head: withoutHalf(beginning.slice(0, headChars)), tail: withoutHalf(last.slice(-tailChars)), isWhole: false };
  }
}

/** A character of two parts that was cut in the middle is no text to some programs. */
const withoutHalf = (text) => text.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '');

/** Outputs that are old go, and then the oldest, until those that are being written now have room. */
function tidyOutputs() {
  const files = fs.readdirSync(outputs).filter((name) => !openOutputs.has(name)).flatMap((name) => {
    const stat = quietly(() => fs.lstatSync(path.join(outputs, name)), null);
    return stat?.isFile() ? [{ name, at: stat.mtimeMs, bytes: stat.size }] : [];
  });
  let room = limits.outputsBytes - (openOutputs.size + 1) * limits.outputBytes;
  for (const { name, at, bytes } of files.sort((a, b) => b.at - a.at)) {
    room -= bytes;
    if (room < 0 || Date.now() - at > limits.outputsMs) quietly(() => fs.rmSync(path.join(outputs, name)));
  }
}

/**
 * First the shell joins the group, so that nothing it starts can be outside. Then it becomes the command. Its output goes
 * through a pipe of the shell's own, because the one that Node makes cannot be opened as /dev/stderr.
 */
const TOGETHER = `if [ -n "$2" ] && ! { echo 0 > "$2"; } 2> /dev/null; then echo 'The command could not be started.'; exit 126; fi
exec > >(exec cat) 2>&1
exec ${BASH} -c "$1" bash`;

class Job {
  state = 'running';
  code = null;
  signal = null;
  startedAt = performance.now();
  endedAt = null;
  /** Of its process group, while anything is left in it. */
  leader = null;
  isStopped = false;

  constructor(id, command) {
    this.id = id;
    this.output = new Output(`${id}.txt`);
    this.group = groups.make(id);
    ({ promise: this.done, resolve: this.settle } = Promise.withResolvers());
    this.limit = setTimeout(() => void this.stop(), limits.jobMs);
    this.start(command);
  }

  start(command) {
    const env = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8', ...process.env };
    delete env.AI_COLLAB_GROUPS;
    if (!this.group) env[MARK] = marks.of(this.id);
    let child;
    try {
      // Whoever deletes this folder wants it to be empty, not the end of all commands.
      fs.mkdirSync(folder, { recursive: true });
      child = spawn(BASH, ['-c', TOGETHER, 'bash', command, this.group ? path.join(this.group, 'cgroup.procs') : ''], {
        cwd: folder, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (error) {
      return this.fail(error);
    }
    this.leader = child.pid ?? null;
    let lastSaid = 0;
    let isSilent = false;
    const { promise: silence, resolve: fallSilent } = Promise.withResolvers();
    child.stdout.on('data', (chunk) => {
      lastSaid = performance.now();
      this.output.add(chunk);
    });
    child.stdout.on('error', () => {});
    child.stdout.once('close', () => {
      isSilent = true;
      this.output.close();
      fallSilent();
    });
    child.once('error', (error) => this.fail(error));
    child.once('exit', async (code, signal) => {
      // Something that goes on may hold the output for ever. The command itself has ended, and that is what counts.
      const endedAt = performance.now();
      const isOver = (now) =>
        (now - Math.max(lastSaid, endedAt) > OUTPUT_QUIET_MS || now > endedAt + OUTPUT_LATEST_MS) &&
        (now > endedAt + (this.group ? OUTPUT_LATE_MS : OUTPUT_LATEST_MS) || !this.isSaid());
      while (!isSilent && !isOver(performance.now())) await Promise.race([silence, sleep(hasFiles ? 10 : 50)]);
      // The last of its processes needs a moment to be gone.
      for (let wait = 0; wait < 8 && this.hasRest(); wait += 1) await sleep(wait);
      this.end(code, signal, endedAt);
    });
  }

  fail(error) {
    this.output.add(Buffer.from(`The command could not be started: ${error?.code ?? 'no reason given'}\n`));
    this.output.close();
    this.end(126, null, performance.now());
  }

  end(code, signal, endedAt) {
    if (this.state !== 'running') return;
    clearTimeout(this.limit);
    Object.assign(this, { code, signal, endedAt, state: this.isStopped ? 'stopped' : 'ended' });
    this.settle();
  }

  /** Whether anything that it started still runs, itself included. */
  hasRest() {
    if (this.group) {
      if (!Groups.isEmpty(this.group)) return true;
      Groups.remove(this.group);
      this.group = null;
      this.leader = null;
    }
    // The number belongs to it only as long as somebody of the process group is there.
    if (this.leader && !marks.hasGroup(this.leader)) this.leader = null;
    return this.leader !== null;
  }

  /** Whether nothing of it is left but the program that hands its output on. Then nobody can say any more. */
  isSaid() {
    const names = this.group ? Groups.names(this.group) : marks.names(this.leader);
    return names.length === 0 || (names.length === 1 && names[0] === 'cat');
  }

  /** Gives how many are left, which is none unless the system itself holds one. */
  async stop() {
    this.isStopped ||= this.state === 'running';
    // Where there are groups, one that has ended with nothing left has none any more.
    const isMarked = !groups.base || this.leader !== null;
    const left = this.group ? await Groups.end(this.group) : isMarked ? await marks.end(this) : 0;
    await Promise.race([this.done, sleep(1_000, undefined, { ref: false })]);
    return left;
  }

  look() {
    const isOver = this.state !== 'running';
    return {
      state: this.state,
      code: this.code,
      signal: this.signal,
      ms: Math.round((this.endedAt ?? performance.now()) - this.startedAt),
      bytes: this.output.bytes,
      ...this.output.shown(),
      hasFile: this.output.hasFile,
      goesOn: isOver && this.hasRest(),
    };
  }
}

/** Everything, also what an earlier helper had started. */
async function stopAll() {
  const isMarked = !groups.base || [...jobs.values()].some((job) => !job.group && job.leader);
  for (const job of jobs.values()) job.isStopped ||= job.state === 'running';
  const left = await Promise.all([
    ...[...jobs.values()].filter((job) => job.group).map((job) => Groups.end(job.group)),
    ...(isMarked ? [marks.end(null)] : []),
  ]);
  await Promise.race([Promise.all([...jobs.values()].map((job) => job.done)), sleep(1_000, undefined, { ref: false })]);
  return left.reduce((sum, one) => sum + one, 0);
}

const known = (id) => {
  const job = jobs.get(id);
  if (!job) throw new No('no_such_job');
  return job;
};

/** Waits for the end of a job, but not longer than this. */
async function lookAfter(job, waitMs) {
  const timer = new AbortController();
  await Promise.race([job.done, sleep(waitMs, undefined, timer).catch(() => {})]);
  timer.abort();
  return job.look();
}

const placeOf = (name) => (/^~(?=\/|$)/.test(name) ? path.join(os.homedir(), name.slice(1)) : path.resolve(folder, name));

/** No link on the way to it, so that a list of a folder shows what is in that folder. */
function withoutLinks(name) {
  const place = placeOf(name);
  const above = path.dirname(place);
  if (fs.realpathSync(above) !== above) throw new No('link');
  return place;
}

/** Makes a folder that is not there yet, with those above it, but nothing behind a link. */
function makeFolder(place) {
  if (quietly(() => fs.realpathSync(place), null) === place) return;
  // Something is there after all, so a link is on the way or leads nowhere.
  if (fs.lstatSync(place, { throwIfNoEntry: false })) throw new No('link');
  makeFolder(path.dirname(place));
  fs.mkdirSync(place);
}

/**
 * What lies there, as the app wants to hear it, and never what a link leads to. `isNow`: a file that was moved there or unpacked
 * can bring an old time along, so what counts is when it came to be like that here.
 */
function lookAt(place, { isNow = false } = {}) {
  const stat = quietly(() => fs.lstatSync(place, { throwIfNoEntry: false }), null);
  const kind = stat?.isFile() ? 'file' : stat?.isDirectory() ? 'folder' : stat?.isSymbolicLink() ? 'link' : 'other';
  return {
    kind,
    // A file can say that it is larger than any number the app takes.
    bytes: kind === 'file' ? Math.min(stat.size, Number.MAX_SAFE_INTEGER) : 0,
    mayRun: kind === 'file' && (stat.mode & 0o111) !== 0,
    changedAt: Math.min(Math.max(Math.floor(stat?.mtimeMs ?? 0), isNow ? Math.floor(stat?.ctimeMs ?? 0) : 0, 0), 8.64e15),
    isGone: stat === undefined,
  };
}

let large = { stamp: '', names: [] };
/** What is in a folder, in order. Two names that are no text can look the same. */
function namesIn(place) {
  const { ino, mtimeNs } = fs.lstatSync(place, { bigint: true });
  const stamp = `${mtimeNs} ${ino} ${place}`;
  if (large.stamp === stamp) return large.names;
  const names = fs.readdirSync(place).sort().filter((name, i, all) => name !== all[i - 1]);
  // Reading and sorting all of them again for each answer would take longer than everything else.
  if (names.length > LARGE_FOLDER) large = { stamp, names };
  return names;
}

/** Opens a file without waiting for whoever writes into it, and only if it is one. */
function openPlain(place, flags = 0) {
  const fd = fs.openSync(place, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | flags);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) throw new No('is_folder');
    if (!stat.isFile()) throw new No('not_a_file');
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readAt(fd, at, most) {
  const data = Buffer.allocUnsafe(most);
  let length = 0;
  while (length < most) {
    const read = fs.readSync(fd, data, length, most - length, at + length);
    if (read === 0) break;
    length += read;
  }
  return data.subarray(0, length);
}

function readText(place) {
  const { fd, stat } = openPlain(place);
  try {
    // Files of the system say that they are empty, so the size alone is not enough.
    const data = stat.size > limits.readBytes ? null : readAt(fd, 0, limits.readBytes + 1);
    if (!data || data.length > limits.readBytes) throw new No('too_big');
    if (data.includes(0) || !isUtf8(data)) throw new No('not_text');
    return data.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function writeText(place, text) {
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(place, O_WRONLY | O_CREAT | O_TRUNC | O_NONBLOCK, 0o644);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new No('not_a_file');
    fs.writeFileSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/** SHA-256 of a file with so many bytes. */
function digestOf(place, bytes) {
  const { fd } = openPlain(place, fs.constants.O_NOFOLLOW);
  try {
    return createHash('sha256').update(readAt(fd, 0, bytes)).digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/** One piece of a file, or all of it. It is written beside its place, and gets its name only when nothing is missing. */
function writePiece(place, { at = 0, data, isLast = true, mayRun }) {
  const part = path.join(path.dirname(place), `.${createHash('sha256').update(path.basename(place)).digest('hex').slice(0, 16)}.part`);
  if (at === 0) fs.rmSync(part, { force: true });
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  try {
    const fd = fs.openSync(part, O_WRONLY | O_NOFOLLOW | (at === 0 ? O_CREAT | O_EXCL : 0), mayRun ? 0o755 : 0o644);
    try {
      if (fs.fstatSync(fd).size !== at) throw new No('failed');
      const piece = Buffer.from(data, 'base64');
      for (let done = 0; done < piece.length; ) done += fs.writeSync(fd, piece, done, piece.length - done, at + done);
    } finally {
      fs.closeSync(fd);
    }
    if (isLast) fs.renameSync(part, place);
  } catch (error) {
    quietly(() => fs.rmSync(part, { force: true }));
    throw error;
  }
}

/** Of a link only the link goes. What is not there does not have to go. */
function takeAway(place) {
  try {
    if (fs.lstatSync(withoutLinks(place)).isDirectory()) throw new No('is_folder');
    fs.unlinkSync(place);
  } catch (error) {
    if (codeOf(error) !== 'not_found') throw error;
  }
}

/** Where a text stands, if that is exactly one place. */
function onlyPlace(text, part) {
  const at = text.indexOf(part);
  if (at < 0) return -1;
  if (text.includes(part, at + 1)) throw new No('old_twice');
  return at;
}

const answers = {
  async hello(o) {
    fs.mkdirSync(o.folder, { recursive: true });
    const place = fs.realpathSync(o.folder);
    // Whoever works in this folder is ended with the last job, so it may be none in which others work too.
    const homes = [os.homedir(), quietly(() => fs.realpathSync(os.homedir()), '/')];
    if (homes.some((home) => `${home}/`.startsWith(`${place}/`)) || place === '/') throw new No('not_allowed');
    folder = place;
    // Behind a link lies something that others have made.
    isOurs = !fs.lstatSync(o.folder).isSymbolicLink();
    ({ outputs, limits } = o);
    // Somebody may have put something else in these places. Then only what needs them does not work.
    for (const dir of [path.join(folder, 'from-you'), path.join(folder, 'results'), outputs]) quietly(() => fs.mkdirSync(dir, { recursive: true }));
    quietly(tidyOutputs);
    keepLooking(limits.quietMs);
    // Of an earlier helper that was ended itself. Without groups it can be found only now, by the folder.
    await (groups.base ? groups.swept : marks.end(null));
    return { node: process.version, way: groups.base ? 'groups' : 'marks' };
  },

  async run({ job: id, command, waitMs }) {
    if ([...jobs.values()].filter((job) => job.state === 'running').length >= limits.jobs) throw new No('too_many_jobs');
    if (jobs.has(id)) throw new No('failed');
    for (const [name, job] of jobs) if (jobs.size >= ENDED_KEPT && job.state !== 'running' && !job.hasRest()) jobs.delete(name);
    jobs.set(id, new Job(id, command));
    return lookAfter(jobs.get(id), waitMs);
  },

  look: ({ job, waitMs }) => lookAfter(known(job), waitMs),

  async stop({ job: id }) {
    if (id === undefined) return { left: await stopAll() };
    const job = known(id);
    return { left: await job.stop(), ...job.look() };
  },

  read({ path: name, from, most }) {
    const text = readText(placeOf(name));
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let part = '';
    let next = from;
    for (let room = most; next <= lines.length; next += 1) {
      room -= Buffer.byteLength(lines[next - 1]);
      if (room < 0) break;
      part += lines[next - 1];
    }
    // One line that is longer than all that may be shown. The next step goes on behind it.
    const isCut = part === '' && next <= lines.length;
    if (isCut) part = withoutHalf(new StringDecoder('utf8').write(Buffer.from(lines[next++ - 1]).subarray(0, most)));
    return { text: part, lines: lines.length, next: next <= lines.length ? next : null, isCut };
  },

  write({ path: name, text }) {
    const place = placeOf(name);
    fs.mkdirSync(path.dirname(place), { recursive: true });
    writeText(place, text);
    return {};
  },

  change({ path: name, old, text: fresh }) {
    if (old === '') throw new No('old_empty');
    const place = placeOf(name);
    const text = readText(place);
    let [part, by] = [old, fresh];
    let at = onlyPlace(text, part);
    if (at < 0 && text.includes('\r\n')) {
      // An AI cannot see that lines end in another way here.
      [part, by] = [old, fresh].map((one) => one.replace(/\r?\n/g, '\r\n'));
      at = onlyPlace(text, part);
    }
    if (at < 0) throw new No('old_missing');
    try {
      writeText(place, text.slice(0, at) + by + text.slice(at + part.length));
    } catch (error) {
      // A full disk must not cost the file that was there.
      quietly(() => writeText(place, text));
      throw error;
    }
    return { line: text.slice(0, at).split('\n').length };
  },

  list({ path: name, from }) {
    const place = withoutLinks(name);
    if (fs.lstatSync(place).isSymbolicLink()) throw new No('link');
    const dir = fs.opendirSync(place);
    const entries = [];
    let at = 0;
    let bytes = 0;
    let isMore = false;
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync(), at += 1) {
        if (at < from) continue;
        isMore = entries.length === limits.listed || bytes > MAX_LIST_BYTES;
        if (isMore) break;
        const { kind, bytes: size, changedAt } = lookAt(path.join(place, entry.name));
        const found = { name: entry.name, kind, bytes: size, changedAt };
        entries.push(found);
        bytes += Buffer.byteLength(JSON.stringify(found));
      }
    } finally {
      dir.closeSync();
    }
    return { entries, next: isMore ? at : null };
  },

  /**
   * What is in a folder and in those below it. The order is that of the names, part by part, so what is in a folder comes right
   * after it. An answer begins behind `after`, whatever has come or gone since the last one.
   */
  walk({ path: name, skip, after }) {
    const base = withoutLinks(name);
    if (fs.lstatSync(base).isSymbolicLink()) throw new No('link');
    // One that begins looks at everything itself.
    if (after === undefined) large = { stamp: '', names: [] };
    const skipped = new Set(skip);
    const isSkipped = (one) => skipped.has(one.toLowerCase());
    /** The folder that is looked at now, after all those in which it lies. */
    const open = [{ before: '', names: namesIn(base), next: 0 }];
    const enter = (below) => quietly(() => open.push({ before: `${below}/`, names: namesIn(`${base}/${below}`), next: 0 }), 0) > 0;
    for (const part of after?.split('/') ?? []) {
      const here = open.at(-1);
      const next = here.names.findIndex((one) => one > part);
      here.next = next < 0 ? here.names.length : next;
      const below = here.before + part;
      // Something else can lie there by now.
      if (isSkipped(part) || lookAt(`${base}/${below}`).kind !== 'folder' || !enter(below)) break;
    }

    const entries = [];
    let [bytes, counted] = [0, 0];
    for (let here = open.at(-1); here; here = open.at(-1)) {
      const one = here.names[here.next++];
      if (one === undefined) {
        open.pop();
        continue;
      }
      const below = here.before + one;
      const { isGone, ...seen } = lookAt(`${base}/${below}`, { isNow: true });
      // A name that is no text cannot be looked for, so it only seems to be gone.
      if (isGone && !one.includes('\ufffd')) continue;
      const hasDigest = seen.kind === 'file' && seen.bytes <= limits.mediaFileBytes;
      const isFull = entries.length === limits.listed || bytes > MAX_LIST_BYTES || (hasDigest && counted + seen.bytes > limits.walkedBytes);
      if (isFull) return { entries, isAll: false, now: Date.now() };
      let digest = null;
      if (hasDigest) {
        digest = quietly(() => digestOf(`${base}/${below}`, seen.bytes), null);
        counted += seen.bytes;
      }
      // What cannot be opened is nothing that the app could take, and it must not look like an empty folder.
      const isClosed = hasDigest ? !digest : seen.kind === 'folder' && !isSkipped(one) && !enter(below);
      const found = { path: below, ...seen, ...(isClosed && { kind: 'other', bytes: 0, mayRun: false }), digest };
      entries.push(found);
      bytes += Buffer.byteLength(JSON.stringify(found));
    }
    return { entries, isAll: true, now: Date.now() };
  },

  /** One piece of a file that the app sends. */
  take({ path: name, ...piece }) {
    if (piece.at === 0) makeFolder(path.dirname(placeOf(name)));
    writePiece(withoutLinks(name), piece);
    return {};
  },

  /** Many small files at once, and some that go. Those that did not work come back by their number in the list. */
  fill({ path: name, files }) {
    const base = placeOf(name);
    makeFolder(base);
    const no = [];
    for (const [i, { path: below, isGone, ...content }] of files.entries()) {
      const place = `${base}/${below}`;
      try {
        if (isGone) {
          takeAway(place);
          continue;
        }
        makeFolder(path.dirname(place));
        writePiece(place, content);
      } catch (error) {
        no.push([i, codeOf(error)]);
      }
    }
    return { no };
  },

  /** One piece of a file for the app. `stamp` changes when somebody writes into it meanwhile. */
  give({ path: name, at }) {
    const { fd, stat } = openPlain(withoutLinks(name), fs.constants.O_NOFOLLOW);
    try {
      const data = readAt(fd, at, Math.max(0, Math.min(limits.pieceBytes, stat.size - at)));
      return { data: data.toString('base64'), bytes: stat.size, stamp: `${stat.ino}.${stat.size}.${stat.mtimeMs}` };
    } finally {
      fs.closeSync(fd);
    }
  },

  async sync() {
    await new Promise((resolve) => spawn('sync', { stdio: 'ignore' }).once('exit', resolve).once('error', resolve));
    return {};
  },

  beat() {
    // What has ended meanwhile is let go, before the system gives its number to somebody else.
    for (const job of jobs.values()) if (job.state !== 'running') job.hasRest();
    const { bsize, blocks, bavail } = fs.statfsSync(folder);
    return { all: bsize * blocks, free: bsize * bavail };
  },
};

let isEnding = false;
/** The app is gone, or it wants this. Nobody could look at what runs any more, so it ends too. */
async function end(code = 0) {
  if (isEnding) return;
  isEnding = true;
  await stopAll();
  if (groups.base) Groups.remove(groups.base);
  process.exit(code);
}

let quiet = 0;
let looking;
/**
 * Counts how long the app has been silent. A machine that was asleep wakes up hours later by its clock, but the app was
 * asleep as well, so one look never counts for more than two.
 */
function keepLooking(quietMs) {
  clearInterval(looking);
  const every = quietMs / LOOKS;
  let last = performance.now();
  looking = setInterval(() => {
    const now = performance.now();
    quiet += Math.min(now - last, 2 * every);
    last = now;
    if (quiet >= quietMs) void end();
  }, every);
}

async function receive(line) {
  const { id, do: what, ...o } = JSON.parse(line);
  if (what !== 'hello' && !folder) throw new Error('Nobody has said hello yet.');
  try {
    say({ id, ok: await answers[what](o) });
  } catch (error) {
    say({ id, no: codeOf(error) });
  }
}

let parts = [];
let size = 0;
/** Not with `readline`: that also ends a line at signs that JSON leaves as they are. */
function read(chunk) {
  quiet = 0;
  let start = 0;
  for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, start)) {
    parts.push(chunk.subarray(start, at));
    const line = Buffer.concat(parts).toString('utf8');
    parts = [];
    size = 0;
    start = at + 1;
    receive(line).catch(fail);
  }
  parts.push(chunk.subarray(start));
  size += chunk.length - start;
  if (size > MAX_REQUEST_BYTES) fail(new Error('A request is too long.'));
}

function fail(error) {
  console.error(error);
  void end(1);
}

const groups = new Groups();
process.on('uncaughtException', fail);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => void end());
process.stdout.on('error', () => void end());
process.stdin.on('data', read).on('end', () => void end()).on('error', () => void end());
keepLooking(FIRST_QUIET_MS);
