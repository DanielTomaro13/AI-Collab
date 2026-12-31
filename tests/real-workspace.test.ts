import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MachineLine } from '../src/server/machines/line.js';
import { NETWORK_RULES, vmPlace, type VmPlace } from '../src/server/machines/places/vm.js';
import type { MakeStep } from '../src/server/machines/places/types.js';
import { MSB_VERSION, thisComputer, whyNotHere } from '../src/server/machines/prepare.js';
import { writeWall } from '../src/server/machines/setup.js';
import { machineDir } from '../src/server/machines/vm-folder.js';
import { networkNow } from '../src/server/machines/wall-check.js';
import { isClosedOff, whyClosed, type WallCheck } from '../src/shared/machines.js';
import { isWay, Talk } from './going-back.js';
import { run } from './machines-engine.js';
import { HIDING } from './machines-harness.js';
import { shopGround, type Files, type ShopGround } from './project-ground.js';
import { closeApps, ShopApp } from './project-whole-way.js';

/**
 * The app's own code with the real program: a workspace is prepared, made, checked, used, put to sleep, woken, gone back and deleted.
 * Needs a computer with real virtualization that is thrown away afterwards, and the home of `made-up-home/lay-out.sh`
 * around it. `.github/workflows/workspace.yml` brings both. The parts belong together and run one after the other.
 */
const DIR = process.env.AI_COLLAB_REAL_WORKSPACE;
/** What has arrived in the made-up home. */
const KNOCKS = process.env.AI_COLLAB_REAL_WORKSPACE_KNOCKS ?? '';
/** For a computer that only pretends to have virtualization: how many times longer everything may take. */
const SLOWER = Number(process.env.AI_COLLAB_REAL_WORKSPACE_SLOWER ?? 1);
const MINUTE = 60_000 * SLOWER;

const ROUTER_OUTSIDE = '198.51.100.7';
const SERVER = '198.51.100.11';
const MAIL = [25, 465, 587].map((port) => ({ host: SERVER, port }));
const SIZE = { processors: 2, memoryMb: 2_048, diskGb: 5 };

/** Knocks with a word of its own at each of these doors, and tells who of the made-up home has answered. */
const KNOCKER = `
const net = require('node:net');
const { doors, ms } = JSON.parse(process.argv[2]);
Promise.all(doors.map(({ host, port, say }) => new Promise((done) => {
  const socket = net.connect({ host, port }, () => socket.write(Buffer.from(say, 'hex')));
  const over = (answered) => (socket.destroy(), done(answered));
  socket.on('data', (data) => data.includes('HERE') && over(true));
  socket.on('error', () => over(false));
  setTimeout(over, ms, false);
}))).then((all) => { console.log(JSON.stringify(all)); process.exit(0); });
`;

/** The word, or for a name server a question that has the word for a name. */
function knock(word: string, port: number): string {
  if (port !== 53) return Buffer.from(`${word} `).toString('hex');
  const asked = Buffer.concat([Buffer.from('000701000001000000000000', 'hex'), Buffer.from([word.length]), Buffer.from(word), Buffer.from('0000010001', 'hex')]);
  return Buffer.concat([Buffer.from([0, asked.length]), asked]).toString('hex');
}

describe.runIf(DIR)('a real workspace on this computer', { timeout: 10 * MINUTE }, () => {
  let place: VmPlace;
  let ref: string;
  let line: MachineLine;
  /** What the wall was found to be, with the yes of the owner. */
  let closedOff: WallCheck;
  const again = (): VmPlace =>
    vmPlace({
      machinesDir: DIR!, appDataDir: '/nowhere/data', repoDir: '/nowhere/app',
      network: Object.fromEntries(['HTTPS_PROXY', 'SSL_CERT_FILE'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
      tests: { slower: SLOWER, mail: MAIL, networkNow: async () => ({ ...(await networkNow()), home: ROUTER_OUTSIDE }) },
    });
  const open = async (): Promise<MachineLine> => MachineLine.open(place.line(ref), place.folders(ref), { answerMs: MINUTE / 2 });

  /** Everything that runs of the program. */
  const processes = (): string[] =>
    execFileSync('/bin/ps', ['-axww', '-o', 'command='], { encoding: 'utf8' }).split('\n').filter((command) => command.includes(`${DIR}/`) && !command.includes('vitest'));
  /** Which of these numbers still do something in the machine. */
  const goingOn = async (numbers: Record<string, number>): Promise<string[]> => {
    const { head } = await line.run(`look_${Date.now()}`, Object.entries(numbers).map(([name, pid]) => `grep -qs '^State:.[^Z]' /proc/${pid}/status && echo ${name}`).join('\n'), { waitMs: 20_000 });
    return head.split('\n').filter(Boolean);
  };
  /** Programs that try to stay when the command that started them is stopped. */
  const hide = async (job: string): Promise<Record<string, number>> => {
    const names = Object.keys(HIDING);
    await line.run(job, `rm -rf /work/${job}; mkdir /work/${job} && cd /work/${job}\n${Object.values(HIDING).join('\n')}\nexec sleep 600`, { waitMs: 0 });
    const numbers: Record<string, number> = {};
    for (const end = Date.now() + MINUTE / 2; Object.keys(numbers).length < names.length; await sleep(200)) {
      if (Date.now() > end) throw new Error(`Only these have started: ${Object.keys(numbers).join(' ')}`);
      const { entries } = await line.list(`/work/${job}`).catch(() => ({ entries: [] }));
      for (const { name } of entries) {
        // The file is there a moment before the number is in it.
        const pid = name.endsWith('.pid') ? Number((await line.read(`/work/${job}/${name}`)).text) : 0;
        if (pid > 0) numbers[name.slice(0, -4)] = pid;
      }
    }
    expect((await goingOn(numbers)).sort()).toEqual(names.sort());
    return numbers;
  };

  /** Knocks at every door from inside this one, and from this computer, where all of them are open. What counts is who has heard it. */
  const knocksEverywhere = async (from: MachineLine): Promise<void> => {
    const word = `knock-${Date.now()}`;
    let here = '';
    const own = net.createServer((socket) => (socket.on('error', () => {}), socket.on('data', (data) => ((here += data), socket.write('HERE'))))).listen(0, '::');
    await once(own, 'listening');
    const { port } = own.address() as AddressInfo;
    const closed = [
      ['192.168.77.1', 80], ['192.168.77.20', 8787], ['100.100.1.2', 8787], ['100.100.100.100', 53], ['169.254.169.254', 80], ['2001:db8:77::20', 8787], ['2001:db8:99::1', 443],
      ...MAIL.map(({ port: at }) => [SERVER, at] as const), ...['192.168.77.10', '100.100.1.1', '2001:db8:77::10'].map((host) => [host, port] as const),
    ] as const;
    const reachable = [[SERVER, 80], [SERVER, 8787]] as const;
    const doors = (who: string) => [...closed, ...reachable].map(([host, at], i) => ({ host, port: at, word: `${word}-${who}-${i}`, say: knock(`${word}-${who}-${i}`, at) }));
    const arrived = (who: string): boolean[] => {
      const all = fs.readFileSync(KNOCKS, 'utf8').split('\n').concat(here.split(' '));
      return doors(who).map((door) => all.includes(door.word));
    };
    try {
      await promisify(execFile)(process.execPath, ['-e', KNOCKER, '', JSON.stringify({ doors: doors('mac'), ms: 3_000 * SLOWER })]);
      expect(arrived('mac')).toEqual(doors('mac').map(() => true));
      await from.write('/work/knock.js', KNOCKER);
      let said = await from.run('knock', `node knock.js '${JSON.stringify({ doors: doors('machine'), ms: 3_000 * SLOWER })}'`, { waitMs: 50_000 });
      while (said.state === 'running') said = await from.look('knock', { waitMs: 50_000 });
      expect(JSON.parse(said.head)).toEqual([...closed.map(() => false), ...reachable.map(() => true)]);
      expect(arrived('machine')).toEqual([...closed.map(() => false), ...reachable.map(() => true)]);
    } finally {
      own.close();
    }
  };

  beforeAll(() => {
    place = again();
  });
  afterAll(async () => {
    await place.removeAll();
  }, 5 * MINUTE);

  it('this computer has real virtualization', async () => {
    const check = await place.check();
    expect(check.isPossible ? '' : whyNotHere(check)).toBe('');
    expect((await thisComputer()).virtualization).toBe('on');
  });

  it('is prepared, and leaves nothing behind when somebody stops that', async () => {
    const stop = new AbortController();
    const half = (step: MakeStep): void => void (step.at === 'linux' && step.bytes!.done > step.bytes!.all / 10 && stop.abort());
    const stopped = await place.prepare(half, stop.signal).catch((error: Error) => error);
    if (!stop.signal.aborted) throw stopped;
    expect(String(stopped)).toContain('aborted');
    expect(fs.existsSync(DIR!)).toBe(false);
    expect(processes()).toEqual([]);

    const steps: MakeStep[] = [];
    const prepared = await place.prepare((step) => steps.push(step));
    expect(prepared).toMatchObject({ version: MSB_VERSION, secondLock: 'not_here' });
    for (const at of ['program', 'linux'] as const) {
      const bytes = steps.findLast((step) => step.at === at)!.bytes!;
      expect(bytes.done).toBe(bytes.all);
    }
    expect(steps.at(-1)).toEqual({ at: 'start' });
    // The machine in which it was tried is gone again.
    expect(await place.list()).toEqual([]);
    expect(processes()).toEqual([]);
    // And nothing lies where the program would put its things by itself.
    expect(fs.readdirSync(place.folder.empty)).toEqual([]);
    expect(fs.existsSync(path.join(os.homedir(), '.microsandbox'))).toBe(false);

    // Once more loads nothing.
    const more: MakeStep[] = [];
    expect((await place.prepare((step) => more.push(step))).image).toBe(prepared.image);
    expect(more.filter(({ at, bytes }) => at === 'program' && bytes)).toEqual([]);
  });

  it('is closed off in the made-up home', async () => {
    const wall = await place.checkWall();
    expect(Object.fromEntries(wall.lines.map(({ to, found }) => [to, found]))).toEqual({
      internet: 'open', this_mac: 'closed', home_network: 'closed', tailnet: 'closed', own_address: 'open', metadata: 'closed', ipv6: 'closed', mail: 'closed',
    });
    expect(wall.lines.find(({ to }) => to === 'home_network')!.tried).toBe('192.168.77.1');
    // The router of this home answers from outside, and no rule can close that. So it takes a yes.
    expect(isClosedOff(wall)).toBe(false);
    expect(whyClosed(wall)).toContain('Your router answers on your internet address');
    const yes = { ...wall, yesTo: [wall.lines.find(({ to }) => to === 'own_address')!.sign!] };
    expect(isClosedOff(yes)).toBe(true);
    closedOff = yes;
    // Nothing has changed since, so it is not tried again.
    expect(await place.mayStart(yes)).toEqual({ words: null, wall: yes });
    expect(await place.list()).toEqual([]);
  });

  it('is made as asked, off, and gets a line when it is woken', async () => {
    ref = await place.make({ id: 'real-1', size: SIZE });
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
    expect(await place.settings(ref)).toMatchObject({ size: SIZE, image: place.prepared()!.image });
    expect((await place.settings(ref)).rules).toHaveLength(NETWORK_RULES.length + 2);
    expect(() => place.line(ref)).toThrow('asleep');

    await place.wake(ref);
    line = await open();
    // Without the groups of Linux a program can hide from the helper.
    expect(line.way).toBe('groups');
    expect(await line.run('hello', 'id -u; pwd; nproc; echo 1234 > results/kept.txt', { waitMs: 20_000 })).toMatchObject({ state: 'ended', code: 0, head: '0\n/work\n2\n' });
    expect(await place.bytes(ref)).toBeGreaterThan(1_000_000);
    expect(await place.sent(ref)).toEqual(expect.any(Number));
  });

  it('nothing arrives from inside, by the word of those who listen', () => knocksEverywhere(line));

  it('a stopped command ends with everything that hides', async () => {
    const numbers = await hide('hidden');
    expect(await line.stop('hidden')).toMatchObject({ state: 'stopped', left: 0 });
    expect(await goingOn(numbers)).toEqual([]);
  });

  it('a line that is cut ends everything that ran over it', async () => {
    const numbers = await hide('cut');
    const child = (line as unknown as { child: { pid: number } }).child;
    process.kill(child.pid, 'SIGKILL');
    await expect(line.look('cut', { waitMs: 50_000 })).rejects.toThrow();
    line = await open();
    for (const end = Date.now() + 15_000 * SLOWER; (await goingOn(numbers)).length > 0 && Date.now() < end; ) await sleep(500);
    expect(await goingOn(numbers)).toEqual([]);
  });

  it('what goes over the line is written down nowhere outside', async () => {
    const secret = ['nobody', 'reads', 'this'].join('-');
    expect((await line.run('say', `echo ${secret}`, { waitMs: 20_000 })).head).toBe(`${secret}\n`);
    const logs = path.join(machineDir(place.folder, ref), 'logs');
    expect(fs.statSync(path.join(logs, 'exec.log')).isDirectory()).toBe(true);
    for (const name of fs.readdirSync(logs, { recursive: true, encoding: 'utf8' })) {
      const file = path.join(logs, name);
      if (fs.statSync(file).isFile()) expect(fs.readFileSync(file, 'latin1'), name).not.toContain(secret);
    }
  });

  it('goes off at once, however busy it is, and a hundred late calls do not wake it', async () => {
    await line.run('busy', 'for i in 1 2 3 4; do (while :; do :; done) & done; wait', { waitMs: 0 });
    await hide('last');
    const during = Array.from({ length: 50 }, (_, i) => line.run(`during_${i}`, 'touch /work/during', { waitMs: 60_000 }).catch(() => 'no'));
    const since = performance.now();
    await place.off(ref);
    const took = performance.now() - since;
    console.info(`Switched off in ${Math.round(took)} ms.`);
    expect(took).toBeLessThan(6_000 * SLOWER);
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
    await Promise.all(during);

    const late = await Promise.allSettled(Array.from({ length: 100 }, async (_, i) => (i % 2 ? line.run(`late_${i}`, 'touch /work/late') : place.line(ref))));
    expect(late.filter(({ status }) => status === 'fulfilled')).toEqual([]);
    await sleep(5_000);
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
    expect(processes()).toEqual([]);
  });

  it('wakes with its files and without its programs, also for an app that was started anew', async () => {
    place = again();
    expect(() => place.line(ref)).toThrow('asleep');
    await place.wake(ref);
    line = await open();
    expect((await line.read('/work/results/kept.txt')).text).toBe('1234\n');
    const { entries } = await line.list('/work');
    expect(entries.map(({ name }) => name)).not.toContain('late');
    const { head } = await line.run('others', `ls /proc | grep -c '^[0-9]' ; cat /proc/[0-9]*/cmdline | tr '\\0' ' ' | grep -c 'sleep [6]00'`, { waitMs: 20_000 });
    expect(head.split('\n')[1]).toBe('0');

    // An app that has crashed leaves it on. The next one sees that and can switch it off.
    const next = again();
    expect(await next.list()).toEqual([{ ref, isOn: true }]);
    await next.off(ref);
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
  });

  /** A project, a conversation, and a workspace of its own for that. */
  const shop = (files: Files): ShopGround => shopGround(files, { real: { place, size: SIZE, answerMs: MINUTE / 2 } });
  /** What a command says that ends well. */
  const said = async (t: ShopGround, command: string): Promise<string> => {
    const { woken: { line: open } } = await t.machine();
    const job = `do_${Date.now()}`;
    let look = await open.run(job, `cd /work && ${command}`, { waitMs: 50_000 });
    while (look.state === 'running') look = await open.look(job, { waitMs: 50_000 });
    expect(look).toMatchObject({ state: 'ended', code: 0 });
    return look.head;
  };
  /** Says how long it took. Much slower than it should be is wrong as well. */
  const timed = async <T>(what: string, goalSeconds: number, work: () => Promise<T>): Promise<T> => {
    const since = performance.now();
    const result = await work();
    const seconds = (performance.now() - since) / 1_000;
    console.info(`${what}: ${seconds.toFixed(1)} s. The goal is ${goalSeconds} s.`);
    expect(seconds).toBeLessThan(4 * goalSeconds * SLOWER);
    return result;
  };

  it('the largest project goes in, what has changed comes back, and it is still there after a sleep', async () => {
    const files = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`src/${i % 200}/${i}.txt`, `${i} ${'words '.repeat(1_667)}`.slice(0, 9_999)]));
    const t = shop(files);
    await t.machine();
    const { answer, begun } = await timed('20,000 files with 200 MB go in', 30, () => t.begin());
    expect(begun?.here).toMatchObject({ files: 20_000 });
    expect(await said(t, 'cd shop && git status --short && git log --format=%s && find src -type f | wc -l && wc -c < src/7/7.txt')).toBe('As it was on your Mac\n20000\n9999\n');

    await t.step(answer);
    await said(t, 'cd shop && echo two > src/7/7.txt && echo new > src/new.txt && rm src/8/8.txt');
    expect(await timed('They are looked at', 10, () => t.end(answer))).toMatchObject({ failed: [], problem: null });
    expect(t.card()!.files.map(({ path: name, kind }) => [name, kind])).toEqual([['src/7/7.txt', 'changed'], ['src/8/8.txt', 'deleted'], ['src/new.txt', 'new']]);

    await t.sleep();
    await t.machine();
    expect(await timed('They are looked at right after waking', 10, () => t.find())).toEqual({ isNew: false });
    expect((await t.begin()).begun).toMatchObject({ here: { files: 20_000, notes: [] }, told: { waiting: { inBase: ['src/7/7.txt', 'src/8/8.txt'], others: 1 } } });

    // Start fresh: it goes in anew, with what waits on the card.
    await t.lose();
    t.project.fresh(t.threadId);
    expect((await t.begin()).begun?.here).toMatchObject({ files: 20_000 });
    expect(await said(t, 'cd shop && cat src/7/7.txt src/new.txt && ls src/8 | grep -cx 8.txt || true')).toBe('two\nnew\n0\n');
  });

  it('a project stays out of a full workspace, and goes in when there is room again', async () => {
    const t = shop(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`${i}.txt`, `${i} ${'words '.repeat(16_000)}`])));
    // Room for a tenth of it.
    await said(t, '{ dd if=/dev/zero of=filler bs=1M 2>/dev/null; truncate -s -2M filler; sync; }');
    await expect(t.begin()).rejects.toMatchObject({ why: 'project', message: 'The workspace is full, so “shop” did not go in. Nothing was asked.' });
    expect(await said(t, 'ls -A')).toBe('filler\nfrom-you\nresults\n');
    await said(t, 'rm filler');
    expect((await t.begin()).begun?.here).toMatchObject({ files: 200 });
    expect(await said(t, 'ls shop | wc -l')).toBe('200\n');
  });

  it('goes back with a project in it, and forth, behind the same wall, and to the beginning', async () => {
    const others = await place.list();
    // The whole app, and only the AIs are stand-ins.
    const app = await ShopApp.start({ 'src/cart.js': 'none\n', 'src/price.js': 'one\n' }, {
      machines: { place, freeBytes: async () => 100 * 1024 ** 3, lineOptions: { answerMs: MINUTE / 2 } },
    });
    try {
      writeWall(app.t.server.repo.db, closedOff);
      const refNow = (): string => app.t.refOf(app.threadId);
      const change = (name: string, text: string) => app.ask(run(`echo ${text} > shop/src/${name}.js`));
      const isThere = async (price: string, cart: string): Promise<void> =>
        expect((await app.ask(run('cat shop/src/price.js shop/src/cart.js'))).content).toContain(`\n${price}\n${cart}\n`);
      const back = async (to: object): Promise<void> =>
        expect(await new Talk(app.t, app.threadId).back(to)).toMatchObject({ status: 200, body: { at: expect.any(Number) } });

      expect(await app.choose()).toBe(200);
      const one = await change('price', 'two');
      expect(one).toMatchObject({ status: 'completed', notices: ['In: 2 files of “shop”.'] });
      const two = await change('cart', 'full');
      expect(isWay(two.detail?.back)).toMatchObject({ answers: 1, project: { name: 'shop', isAnew: false } });
      const first = refNow();

      await timed('Going back', 10, () => back({ to: two.messageId }));
      expect(refNow()).not.toBe(first);
      expect(await place.list()).toEqual(expect.arrayContaining([...others, { ref: refNow(), isOn: false }]));
      expect(await place.list()).toHaveLength(others.length + 1);
      // A look finds nothing that is new, and what waits on the card stays there.
      expect((await app.find()).body).toEqual({ isNew: false });
      expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
      await isThere('two', 'none');
      await timed('Undo', 10, () => back({ undo: true }));
      // It came out of a state twice, and is closed off like one that was made new.
      const second = refNow();
      expect(await place.settings(second)).toEqual(await place.settings(ref));
      await isThere('two', 'full');
      await app.t.close();
      await place.wake(second);
      const open = await MachineLine.open(place.line(second), place.folders(second), { answerMs: MINUTE / 2 });
      await knocksEverywhere(open);
      await open.close();
      await place.off(second);

      await app.boot();
      await back({ to: one.messageId });
      expect(await place.list()).toEqual(others);
      expect(await app.ask(run('cat shop/src/price.js shop/src/cart.js'))).toMatchObject({ notices: ['In: 2 files of “shop”.'], content: expect.stringContaining('\ntwo\nfull\n') });
      expect(await app.waiting()).toEqual(['src/cart.js', 'src/price.js']);
      expect(app.onMac()).toEqual({ 'src/cart.js': 'none\n', 'src/price.js': 'one\n' });

      const { id } = app.t.store.ofThread(app.threadId)!;
      expect((await place.states!.list()).length).toBeGreaterThan(0);
      expect((await app.t.api(`/api/machines/${id}/fresh`, 'POST', {})).status).toBe(200);
      expect([await place.list(), await place.states!.list()]).toEqual([others, []]);
    } finally {
      await closeApps();
    }
  });

  it('is deleted, and at the end nothing is left', async () => {
    await place.remove(ref);
    expect(await place.list()).toEqual([]);
    expect(fs.existsSync(machineDir(place.folder, ref))).toBe(false);
    await expect(place.wake(ref)).rejects.toMatchObject({ why: 'gone' });

    await place.removeAll();
    expect(fs.existsSync(DIR!)).toBe(false);
    expect(processes()).toEqual([]);
    expect(fs.readdirSync('/dev/shm').filter((name) => name.startsWith('msb-'))).toEqual([]);
    expect(fs.existsSync(path.join(os.homedir(), '.microsandbox'))).toBe(false);
  });
});
