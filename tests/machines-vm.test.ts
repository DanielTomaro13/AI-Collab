import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { MachineLine } from '../src/server/machines/line.js';
import { flagsBack, flagsFor, NETWORK_RULES, whatDiffers, type NewMachine } from '../src/server/machines/places/vm.js';
import { LINUX_IMAGES } from '../src/server/machines/prepare.js';
import { CLOSED_IPV4 } from '../src/server/security/private-address.js';
import { isAlive, until } from './machines-harness.js';
import { GB, npm, vmHere, type Fault, type VmHere } from './vm-harness.js';

const SIZE = { processors: 2, memoryMb: 3_072, diskGb: 20 };
const IMAGE = LINUX_IMAGES[0]!;
const MACHINE: NewMachine = { ref: 'vm-a1', image: IMAGE, size: SIZE };

/** Ready, with one machine that is off. The faults begin after that. */
async function withMachine(tests: Parameters<typeof vmHere>[0] = {}): Promise<VmHere & { ref: string }> {
  await npm();
  const vm = vmHere(tests);
  await vm.place.prepare();
  return { ...vm, ref: await vm.place.make({ id: 'a1', size: SIZE }) };
}
const stateIn = ({ dir }: VmHere): Record<string, { status: string; pid: number; config: { network: { policy: { rules: unknown[] } } } }> =>
  JSON.parse(fs.readFileSync(path.join(dir, 'm', 'machines.json'), 'utf8'));
const NEVER = new AbortController().signal;
const logsOf = ({ dir }: VmHere, ref: string): string => path.join(dir, 'm', 'sandboxes', ref, 'logs');

describe('how a machine is made', () => {
  it('stands in one place, word for word', () => {
    expect(flagsFor(MACHINE).join(' ')).toBe(
      `${IMAGE} --name vm-a1 --pull never --cpus 2 --memory 3072M --root-disk 20G --deployment-profile multi-tenant --idle-timeout 10m --max-duration 3h` +
      ' --max-tcp-connections 256 --net public --net-rule allow@dns,deny@[::/0],deny@10.0.0.0/8,deny@172.16.0.0/12,deny@192.168.0.0/16,deny@100.64.0.0/10,' +
      'deny@169.254.0.0/16,deny@127.0.0.0/8,deny@198.18.0.0/15,deny@192.0.0.0/24,deny@224.0.0.0/4,deny@240.0.0.0/4,deny@0.0.0.0/8,deny@any:tcp:25,deny@any:tcp:465,' +
      'deny@any:tcp:587 -e PIP_BREAK_SYSTEM_PACKAGES=1 -e DEBIAN_FRONTEND=noninteractive',
    );
  });

  it('is the same for one that is made from a state, only that its disk comes from there', () => {
    const [image, ...wall] = flagsFor(MACHINE);
    expect(image).toBe(IMAGE);
    expect(flagsBack('vm-a1-s0a1b2c3d', MACHINE)).toEqual(['--from-snapshot', 'vm-a1-s0a1b2c3d', '--checkpoint', 's', ...wall]);
  });

  it('closes every range that the app itself does not connect to, and nothing is allowed after the name server', () => {
    expect(NETWORK_RULES.filter((rule) => rule.startsWith('allow'))).toEqual(['allow@dns']);
    expect(NETWORK_RULES[0]).toBe('allow@dns');
    for (const range of CLOSED_IPV4) expect(NETWORK_RULES).toContain(`deny@${range}`);
  });

  it('is what the real program showed for it', () => {
    const real = fs.readFileSync('tests/fixtures/msb-inspect.json', 'utf8');
    expect(whatDiffers(real, MACHINE)).toEqual([]);
    expect(whatDiffers(real)).toEqual([]);
  });

  type Real = { config: any };
  it.each<[string, (real: Real) => void]>([
    ['rules', ({ config }) => config.network.policy.rules.splice(5, 1)],
    ['rules', ({ config }) => config.network.policy.rules.reverse()],
    ['rules', ({ config }) => config.network.policy.rules.unshift({ action: 'allow', destination: { group: 'private' }, direction: 'egress', ports: [], protocols: [] })],
    ['rules', ({ config }) => (config.network.policy.rules[2].direction = 'ingress')],
    ['rules', ({ config }) => (config.network.policy.rules[13].ports[0].end = 26)],
    ['network', ({ config }) => (config.network.policy.default_egress = 'allow')],
    ['network', ({ config }) => (config.network.strict = false)],
    ['network', ({ config }) => (config.network.max_connections = null)],
    ['names', ({ config }) => (config.network.dns.rebind_protection = false)],
    ['names', ({ config }) => config.network.dns.nameservers.push('192.168.1.1')],
    ['ports, keys and trust', ({ config }) => config.network.ports.push({ host: 80 })],
    ['ports, keys and trust', ({ config }) => config.network.secrets.secrets.push({})],
    ['ports, keys and trust', ({ config }) => (config.network.tls.enabled = true)],
    ['ports, keys and trust', ({ config }) => (config.network.trust_host_cas = true)],
    ['shared folders', ({ config }) => config.mounts.push({ source: '/' })],
    ['shared folders', ({ config }) => config.patches.push({})],
    ['profile', ({ config }) => (config.deployment_profile = 'single_tenant')],
    ['clocks', ({ config }) => (config.lifecycle.max_duration_secs = null)],
    ['clocks', ({ config }) => (config.lifecycle.idle_timeout_secs = 0)],
    ['image', ({ config }) => (config.manifest_digest = 'sha256:0')],
    ['image', ({ config }) => (config.image.Oci.reference = 'node:latest')],
    ['size', ({ config }) => (config.resources.max_memory_mib = 9_000)],
    ['size', ({ config }) => (config.image.Oci.root_disk.size_mib = 1)],
  ])('sees another %s (%#)', (what, change) => {
    const real = JSON.parse(fs.readFileSync('tests/fixtures/msb-inspect.json', 'utf8')) as Real;
    change(real);
    expect(whatDiffers(JSON.stringify(real), MACHINE)).toEqual([what]);
    // What runs now counts as well as what is written down.
    const right = JSON.parse(fs.readFileSync('tests/fixtures/msb-inspect.json', 'utf8')) as Real;
    expect(whatDiffers(JSON.stringify({ ...right, active_config: real.config }), MACHINE)).toEqual([what]);
  });
});

describe('what the program is never asked for', () => {
  /** The only commands. Nothing copies files, takes a state from a file or changes a machine that is there. */
  const COMMANDS = ['--version', 'pull', 'image', 'ls', 'create', 'inspect', 'start', 'stop', 'exec', 'rm', 'metrics', 'snap'];
  const OF_SNAP = ['create', 'ls', 'rm'];
  const FLAGS = [
    '--version', '--format', '--name', '--pull', '--cpus', '--memory', '--root-disk', '--deployment-profile', '--idle-timeout', '--max-duration',
    '--max-tcp-connections', '--net', '--net-rule', '-e', '-t', '--force', '--stream', '--no-stdin', '--',
    '--from-snapshot', '--checkpoint', '--sandbox', '--all', '-q',
  ];
  const FORBIDDEN =
    /^(?:-[vp].*|--(?:volume|mount.*|port|publish|vsock|secret.*|proxy.*|socks.*|http-connect.*|tls-.*|nested-virt|dangerously-.*|copy.*|tmpfs|compact|replace|conf|file|remote|patch.*|net-conf|net-default.*|dns-nameserver|no-dns-rebind-protection|trust-host-cas.*))$/;

  /** Its own words, without what is run in the machine. */
  const ownWords = (args: string[]): string[] => (args.includes('--') ? args.slice(0, args.indexOf('--')) : args);
  function problems(args: string[]): string[] {
    const words = ownWords(args);
    const rules = words[words.indexOf('--net-rule') + 1] ?? '';
    return [
      ...(COMMANDS.includes(words[0]!) ? [] : [`command ${words[0]}`]),
      ...(words[0] === 'snap' && !OF_SNAP.includes(words[1]!) ? [`command snap ${words[1]}`] : []),
      ...words.filter((word) => word.startsWith('-') && (!FLAGS.includes(word) || FORBIDDEN.test(word))),
      ...(words.includes('--net') && words[words.indexOf('--net') + 1] !== 'public' ? ['another network'] : []),
      // A rule by name can be passed by with another name for the same address.
      ...(words.includes('--net-rule') ? rules.split(',').filter((rule) => !/^(?:allow@dns|deny@(?:any:tcp:\d+|\[::\/0\]|[\d.]+\/\d+))$/.test(rule)) : []),
    ];
  }

  it('is seen by this test', () => {
    for (const flag of [
      '-v', '--volume', '--mount-dir', '--mount-file', '-p', '--port', '--vsock', '--secret', '--secret-env', '--proxy', '--tls-intercept', '--tls-intercept-port', '--nested-virt',
      '--dangerously-allow-anything', '--compact', '--copy', '--tmpfs', '--replace', '--remote', '--net-default-egress',
    ]) {
      expect(problems(['create', IMAGE, flag, 'x']), flag).toEqual([flag]);
      expect(FORBIDDEN.test(flag), flag).toBe(true);
    }
    for (const command of ['copy', 'cp', 'modify', 'snapshot', 'load', 'restore', 'ssh', 'service']) expect(problems([command])).toEqual([`command ${command}`]);
    for (const command of ['export', 'import', 'push', 'restore']) expect(problems(['snap', command])).toEqual([`command snap ${command}`]);
    for (const rule of ['allow@example.com', 'allow@suffix=example.com', 'allow@private', 'allow@any', 'allow@10.0.0.0/8']) {
      expect(problems(['create', '--net-rule', `allow@dns,${rule}`])).toEqual([rule]);
    }
    expect(problems(['create', '--net', 'host'])).toEqual(['another network']);
    expect(problems(['exec', '--stream', 'vm-a1', '--', 'node', '-v'])).toEqual([]);
  });

  it('is not in any command of a whole life, nor when things go wrong', async () => {
    const vm = await withMachine();
    const { place, ref } = vm;
    await place.settings(ref);
    await place.wake(ref);
    place.line(ref);
    await place.sent(ref);
    await place.bytes(ref);
    await place.list();
    vm.goesWrong({ stop: { deaf: 'very' } });
    await place.off(ref);
    vm.goesWrong({ create: { other: 1 } });
    await expect(place.make({ id: 'b2', size: { processors: 4, memoryMb: 6_144, diskGb: 5 } })).rejects.toMatchObject({ why: 'does_not_start' });
    await place.checkWall();
    const states = place.states!;
    await states.save(ref, 'a1-s00000001', NEVER);
    vm.goesWrong({ 'snap create': { half: 1 }, create: { other: 1 } });
    await expect(states.save(ref, 'a1-s00000002', NEVER)).rejects.toThrow();
    await expect(states.back({ id: 'a1', state: 'a1-s00000001', size: SIZE })).rejects.toMatchObject({ why: 'does_not_start' });
    const back = await states.back({ id: 'a1', state: 'a1-s00000001', size: SIZE });
    await place.wake(back);
    await place.off(back);
    await states.save(back, 'a1-s00000003', NEVER);
    await states.bytes('a1-s00000003');
    for (const state of await states.list()) await states.drop(state);
    await states.sweep('a1');
    await place.remove(back);
    await place.remove(ref);
    await place.prepare();
    const calls = vm.calls().map(({ args }) => args);
    // Nothing that it can do is missing here.
    expect([...new Set(calls.map(([command]) => command))].sort()).toEqual([...COMMANDS].sort());
    expect(calls.flatMap(problems)).toEqual([]);
    await place.removeAll();
  });

  it('is not in the code either', () => {
    const files = ['places/vm.ts', 'prepare.ts', 'msb.ts'].map((name) => fs.readFileSync(path.join('src/server/machines', name), 'utf8'));
    const words = files.flatMap((text) => [...text.matchAll(/'(--?[a-z][\w-]*)'/g)].map(([, word]) => word!));
    // Of Node, of `ps` and of `sandbox-exec`, not of this program.
    const others = ['-c', '-f', '-axww', '-o', '-n', '-p', '-productVersion'];
    expect(words.length).toBeGreaterThan(20);
    expect(words.filter((word) => !FLAGS.includes(word) && !others.includes(word))).toEqual([]);
    // Nobody else starts it.
    const users = fs.readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && /from '.*\/msb\.js'/.test(fs.readFileSync(path.join('src', name), 'utf8')));
    expect(users.sort()).toEqual(['server/machines/places/vm.ts', 'server/machines/prepare.ts']);
  });
});

describe('the life of a machine', () => {
  it('is made, off, woken, used, put to sleep and deleted', async () => {
    const vm = await withMachine();
    const { place, ref } = vm;
    expect(ref).toBe('vm-a1');
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
    expect(await place.settings(ref)).toEqual({ size: SIZE, image: IMAGE, rules: expect.arrayContaining(['deny@192.168.0.0/16', 'allow@public']) });

    await place.wake(ref);
    expect(await place.list()).toEqual([{ ref, isOn: true }]);
    // The stand-in has no folder of its own for this, so the test brings one.
    const folders = place.folders(ref);
    const line = await MachineLine.open(place.line(ref), folders);
    expect(await line.run('one', 'echo "from $PWD"', { waitMs: 10_000 })).toMatchObject({ state: 'ended', code: 0, head: `from ${folders.work}\n` });

    fs.writeFileSync(path.join(vm.dir, 'm', 'sent.json'), JSON.stringify({ [ref]: 1_234 }));
    expect(await place.sent(ref)).toBe(1_234);
    expect(await place.bytes(ref)).toBeGreaterThan(0);

    const { pid } = stateIn(vm)[ref]!;
    await place.off(ref);
    expect(isAlive(pid)).toBe(false);
    expect(await until(() => line.ended !== null)).toBe(true);
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
    expect(await place.sent(ref)).toBeNull();

    await place.remove(ref);
    expect(await place.list()).toEqual([]);
    expect(fs.existsSync(path.join(vm.dir, 'm', 'sandboxes', ref))).toBe(false);
  });

  it('gives a line only between waking and off, because a command alone would switch it on', async () => {
    const vm = await withMachine();
    const { place, ref } = vm;
    expect(() => place.line(ref)).toThrow('asleep');
    await place.wake(ref);
    const open = [place.line(ref), place.line(ref)];
    await place.off(ref);
    expect(await until(() => open.every((child) => child.signalCode !== null || child.exitCode !== null))).toBe(true);
    const before = vm.calls().length;
    for (let i = 0; i < 100; i += 1) expect(() => place.line(ref)).toThrow('asleep');
    await sleep(300);
    expect(vm.calls()).toHaveLength(before);
    expect(await place.list()).toEqual([{ ref, isOn: false }]);
  });

  it('keeps nothing of what went over the line', async () => {
    const vm = await withMachine();
    const { place, ref } = vm;
    // What was written down while it was made is deleted, and a folder stands where the next record would be.
    expect(fs.readdirSync(logsOf(vm, ref))).toEqual(['exec.log']);
    expect(fs.statSync(path.join(logsOf(vm, ref), 'exec.log')).isDirectory()).toBe(true);
    await place.wake(ref);
    const line = await MachineLine.open(place.line(ref), { work: path.join(vm.root, 'work'), outputs: path.join(vm.root, 'outputs') });
    await line.run('one', 'echo a secret word', { waitMs: 10_000 });
    expect(fs.readdirSync(path.join(logsOf(vm, ref), 'exec.log'))).toEqual([]);
    await place.off(ref);
    expect(fs.readdirSync(logsOf(vm, ref))).toEqual(['exec.log']);
    const all = fs.readdirSync(vm.dir, { recursive: true, encoding: 'utf8' }).map((name) => path.join(vm.dir, name)).filter((file) => fs.statSync(file).isFile() && !file.endsWith('calls.jsonl'));
    expect(all.filter((file) => fs.readFileSync(file).includes('a secret word'))).toEqual([]);
  });

  it.each(['what was written down', 'the machine'])('touches nothing behind a link that lies in the place of %s', async (what) => {
    const vm = await withMachine();
    const theirs = path.join(vm.root, 'letters');
    const deep = path.join('logs', ...Array.from({ length: 80 }, () => 'down'));
    fs.mkdirSync(path.join(theirs, deep), { recursive: true });
    fs.writeFileSync(path.join(theirs, 'logs', 'a.txt'), 'x');
    await vm.place.wake(vm.ref);
    const logs = logsOf(vm, vm.ref);
    const [from, to] = what === 'the machine' ? [path.dirname(logs), theirs] : [logs, path.join(theirs, 'logs')];
    fs.rmSync(from, { recursive: true });
    fs.symlinkSync(to, from);
    await vm.place.off(vm.ref);
    vm.goesWrong({ rm: { refuse: 1 } });
    await vm.place.remove(vm.ref);
    expect(await vm.place.list()).toEqual([]);
    expect(fs.readdirSync(theirs)).toEqual(['logs']);
    expect(fs.readdirSync(path.join(theirs, 'logs')).sort()).toEqual(['a.txt', 'down']);
    expect(fs.existsSync(path.join(theirs, deep))).toBe(true);
  });

  it('counts its disk once at a time, however often somebody asks', async () => {
    const vm = await withMachine();
    const root = path.dirname(logsOf(vm, vm.ref));
    fs.writeFileSync(path.join(root, 'disk'), Buffer.alloc(10_000, 1));
    const open = vi.spyOn(fs.promises, 'opendir');
    const [first, second] = await Promise.all([vm.place.bytes(vm.ref), vm.place.bytes(vm.ref)]);
    expect(first).toBeGreaterThanOrEqual(10_000);
    expect(second).toBe(first);
    expect(open.mock.calls.filter(([dir]) => dir === root)).toHaveLength(1);
    await vm.place.bytes(vm.ref);
    expect(open.mock.calls.filter(([dir]) => dir === root)).toHaveLength(2);
    open.mockRestore();
  });

  it('takes no disk that this computer does not have, and says so when there is too little', async () => {
    let free = 17.9 * GB;
    const vm = await withMachine({ freeBytes: () => free });
    expect((await vm.place.settings(vm.ref)).size).toEqual({ ...SIZE, diskGb: 12 });
    free = 9.9 * GB;
    await expect(vm.place.make({ id: 'b2', size: SIZE })).rejects.toMatchObject({ why: 'space', message: 'It needs 10 GB of free space. There are 9.' });
    // What is there already asks for nothing more.
    expect(await vm.place.check()).toEqual({ isPossible: true });
  });

  it('takes no name that could mean something else', async () => {
    const vm = await withMachine();
    for (const id of ['../x', '-v', 'a b', '', 'x'.repeat(90), 'a/b']) await expect(vm.place.make({ id, size: SIZE }), id).rejects.toThrow('no id');
    for (const ref of ['--force', 'try-1-00000000', '../../x', 'vm-', 'other']) {
      for (const what of ['wake', 'off', 'remove', 'bytes', 'sent', 'settings'] as const) await expect(vm.place[what](ref), `${what} ${ref}`).rejects.toThrow('no workspace');
      expect(() => vm.place.line(ref)).toThrow();
    }
    await expect(vm.place.wake('vm-nobody')).rejects.toMatchObject({ why: 'gone' });
    // It is not on, and it is not there. Nothing is left to do.
    await vm.place.off('vm-nobody');
    await vm.place.remove('vm-nobody');
  });

  it('switches one off that somebody has left on before it wakes it', async () => {
    const vm = await withMachine();
    await vm.place.wake(vm.ref);
    const { pid } = stateIn(vm)[vm.ref]!;
    // Another start of the app.
    const next = vm.another();
    expect(() => next.line(vm.ref)).toThrow('asleep');
    await next.wake(vm.ref);
    expect(isAlive(pid)).toBe(false);
    expect(await next.list()).toEqual([{ ref: vm.ref, isOn: true }]);
    // For the one that woke it, waking it once more does nothing.
    const { pid: second } = stateIn(vm)[vm.ref]!;
    await next.wake(vm.ref);
    expect(stateIn(vm)[vm.ref]!.pid).toBe(second);
  });

  it('stays closed when its rules are not those of today', async () => {
    const vm = await withMachine();
    const machines = stateIn(vm);
    machines[vm.ref]!.config.network.policy.rules.splice(3, 1);
    fs.writeFileSync(path.join(vm.dir, 'm', 'machines.json'), JSON.stringify(machines));
    await expect(vm.place.wake(vm.ref)).rejects.toMatchObject({ why: 'old_rules' });
    expect(await vm.place.list()).toEqual([{ ref: vm.ref, isOn: false }]);
  });
});

describe('when the program goes wrong', () => {
  it.each<[string, Record<string, Fault>]>([
    ['makes nothing and says that it did', { create: { nothing: 1 } }],
    ['makes something else', { create: { other: 1 } }],
    ['stops in the middle', { create: { half: 1 } }],
    ['says no', { create: { refuse: 1 } }],
    ['answers with half a sentence', { inspect: { silent: 1 } }],
  ])('and %s, there is no machine', async (_what, faults) => {
    const vm = await withMachine();
    vm.goesWrong(faults);
    await expect(vm.place.make({ id: 'b2', size: SIZE })).rejects.toMatchObject({ why: 'does_not_start', message: 'The workspace could not be made.' });
    expect(await vm.place.list()).toEqual([{ ref: vm.ref, isOn: false }]);
    expect(fs.readdirSync(path.join(vm.dir, 'm', 'sandboxes'))).toEqual([vm.ref]);
    expect(await vm.place.make({ id: 'b2', size: SIZE })).toBe('vm-b2');
  });

  it('and says that it has started one, that one does not count as on', async () => {
    const vm = await withMachine();
    vm.goesWrong({ start: { nothing: true } });
    await expect(vm.place.wake(vm.ref)).rejects.toMatchObject({ why: 'does_not_start' });
    expect(() => vm.place.line(vm.ref)).toThrow('asleep');
  });

  it.each<[string, Record<string, Fault>]>([
    ['the machine does not listen', { stop: { deaf: true } }],
    ['the program does not manage it either', { stop: { deaf: 'very' } }],
    ['the program says that it is off and has done nothing', { stop: { nothing: true } }],
    ['the program hangs', { stop: { hang: true } }],
  ])('and %s, it still goes off', async (_what, faults) => {
    const vm = await withMachine();
    vm.goesWrong(faults);
    await vm.place.wake(vm.ref);
    const { pid } = stateIn(vm)[vm.ref]!;
    await vm.place.off(vm.ref);
    expect(isAlive(pid)).toBe(false);
    expect(await vm.place.list()).toEqual([{ ref: vm.ref, isOn: false }]);
  });

  it('and gives no answer at all, the machine goes off without it', async () => {
    const vm = await withMachine();
    await vm.place.wake(vm.ref);
    const { pid } = stateIn(vm)[vm.ref]!;
    vm.goesWrong({ stop: { refuse: true }, ls: { refuse: true } });
    await vm.place.off(vm.ref);
    expect(isAlive(pid)).toBe(false);
  });

  it('and nobody can end it, that is not called off', async () => {
    const vm = await withMachine();
    await vm.place.wake(vm.ref);
    vm.goesWrong({ stop: { nothing: true } });
    // As if its process had another name here.
    const real = stateIn(vm);
    const { pid } = real[vm.ref]!;
    const other = spawn('sleep', ['60'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(vm.dir, 'm', 'machines.json'), JSON.stringify({ ...real, [vm.ref]: { ...real[vm.ref], pid: other.pid } }));
    process.kill(pid, 'SIGKILL');
    await until(() => !isAlive(pid));
    await expect(vm.place.off(vm.ref)).rejects.toMatchObject({ why: 'stays_on' });
    other.kill('SIGKILL');
  });

  it('and does not delete, that is said', async () => {
    const vm = await withMachine();
    vm.goesWrong({ rm: { nothing: 1 } });
    await expect(vm.place.remove(vm.ref)).rejects.toThrow('could not be deleted');
    expect(await vm.place.list()).toHaveLength(1);
    await vm.place.remove(vm.ref);
    expect(await vm.place.list()).toEqual([]);
  });

  it('deletes one also when folders lie in it so deep that no path reaches the last one', async () => {
    // 6,000 bytes. A path can have 4,096 on Linux and 1,024 on a Mac.
    const deep = (dir: string): void => {
      execFileSync(process.execPath, ['-e', `process.chdir(${JSON.stringify(dir)}); for (let i = 0; i < 1200; i += 1) { fs.mkdirSync('down'); process.chdir('down'); } fs.writeFileSync('last', '')`]);
    };
    const vm = await withMachine();
    const own = path.dirname(logsOf(vm, vm.ref));
    deep(own);
    // From a try that did not come to its end.
    fs.mkdirSync(path.join(own, 'up-1', 'down'), { recursive: true });
    await vm.place.remove(vm.ref);
    expect(await vm.place.list()).toEqual([]);
    expect(fs.existsSync(own)).toBe(false);
    deep(path.join(vm.dir, 'm'));
    await vm.place.removeAll();
    expect(fs.existsSync(vm.dir)).toBe(false);
  });

  it('switched off while it wakes, it is off', async () => {
    const vm = await withMachine();
    vm.goesWrong({ start: { hang: true } });
    const waking = vm.place.wake(vm.ref).catch((error: Error) => error.message);
    await until(() => vm.calls().some(({ args }) => args[0] === 'start' && args[1] === vm.ref));
    await vm.place.off(vm.ref);
    expect(await waking).toBe('It was switched off.');
    expect(() => vm.place.line(vm.ref)).toThrow('asleep');
    expect(await vm.place.list()).toEqual([{ ref: vm.ref, isOn: false }]);
  });

  it('deletes what a crash in the middle of a try has left, but not what another process is trying now', async () => {
    const vm = await withMachine();
    const machines = stateIn(vm);
    const one = machines[vm.ref]!;
    const names = { gone: 'try-999999999-0a1b2c3d', now: `try-${process.ppid}-0a1b2c3d` };
    fs.writeFileSync(path.join(vm.dir, 'm', 'machines.json'), JSON.stringify({ ...machines, [names.gone]: one, [names.now]: one }));
    await vm.place.checkWall();
    expect(Object.keys(stateIn(vm)).sort()).toEqual([names.now, vm.ref].sort());
    expect(await vm.place.list()).toEqual([{ ref: vm.ref, isOn: false }]);
  });
});

describe('a state of a machine', () => {
  const FIRST = 'a1-s00000001';
  const SECOND = 'a1-s00000002';
  const kept = ({ dir }: VmHere): string[] => {
    const at = path.join(dir, 'm', 'snapshots');
    return fs.existsSync(at) ? fs.readdirSync(at).filter((name) => !['.groups.lock', '.msb-leases', '.snapshot-group-deletions'].includes(name)).sort() : [];
  };
  const rootOf = ({ dir }: VmHere, ref: string): string => path.join(dir, 'm', 'sandboxes', ref, 'root');
  const madeSnaps = (vm: VmHere): number => vm.calls().filter(({ args }) => args[0] === 'snap' && args[1] === 'create').length;
  const refs = async (vm: VmHere): Promise<string[]> => (await vm.place.list()).map(({ ref, isOn }) => `${ref}${isOn ? ' on' : ''}`);
  /** Off, with a file in it, and kept like that. */
  async function withState() {
    const vm = await withMachine();
    const states = vm.place.states!;
    fs.writeFileSync(path.join(rootOf(vm, vm.ref), 'note.txt'), 'first');
    await states.save(vm.ref, FIRST, NEVER);
    return { vm, states };
  }

  it('is kept while the machine is off, and a new machine comes from it with what was in it then', async () => {
    const { vm, states } = await withState();
    fs.writeFileSync(path.join(rootOf(vm, vm.ref), 'note.txt'), 'second');
    expect(await states.list()).toEqual([FIRST]);
    expect(await states.bytes(FIRST)).toBeGreaterThan(0);
    const ref = await states.back({ id: 'a1', state: FIRST, size: SIZE });
    expect(ref).toMatch(/^vm-a1-b[0-9a-f]{8}$/);
    expect(await refs(vm)).toEqual([vm.ref, ref]);
    expect(fs.readFileSync(path.join(rootOf(vm, ref), 'note.txt'), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(rootOf(vm, vm.ref), 'note.txt'), 'utf8')).toBe('second');
    expect(await vm.place.settings(ref)).toEqual(await vm.place.settings(vm.ref));
    // It is a machine like every other: it wakes, and it is kept again.
    await vm.place.wake(ref);
    await vm.place.off(ref);
    await states.save(ref, SECOND, NEVER);
    expect((await states.list()).sort()).toEqual([FIRST, SECOND]);
  });

  it('is never made of a machine that is on', async () => {
    const vm = await withMachine();
    await vm.place.wake(vm.ref);
    await expect(vm.place.states!.save(vm.ref, FIRST, NEVER)).rejects.toThrow('only while it is off');
    expect(madeSnaps(vm)).toBe(0);
    expect(kept(vm)).toEqual([]);
  });

  it('comes back only with the rules of now, and otherwise not at all', async () => {
    const { vm, states } = await withState();
    vm.goesWrong({ create: { other: 1 } });
    await expect(states.back({ id: 'a1', state: FIRST, size: SIZE })).rejects.toMatchObject({ why: 'does_not_start' });
    expect(await refs(vm)).toEqual([vm.ref]);
    await vm.place.wake(vm.ref);
  });

  it.each<[string, Fault]>([
    ['is ended when the machine is already there', { late: 1 }],
    ['does not become ready', { half: 1 }],
  ])('leaves no machine behind when going back %s', async (_what, fault) => {
    const { vm, states } = await withState();
    vm.goesWrong({ create: fault });
    const stop = new AbortController();
    const going = expect(states.back({ id: 'a1', state: FIRST, size: SIZE, signal: stop.signal })).rejects.toThrow(fault.late ? 'It was stopped.' : 'could not be made');
    await until(() => Object.keys(stateIn(vm)).length === 2 || !fault.late);
    if (fault.late) stop.abort(new Error('It was stopped.'));
    await going;
    expect(await refs(vm)).toEqual([vm.ref]);
  });

  it.each<[string, Parameters<NonNullable<VmHere['place']['states']>['back']>[0], object]>([
    ['of another machine', { id: 'b2', state: FIRST, size: SIZE }, { message: expect.stringContaining('no state of that workspace') }],
    ['of a machine whose name only begins like it', { id: 'a', state: FIRST, size: SIZE }, { message: expect.stringContaining('no state of that workspace') }],
    ['with a name that nobody gives', { id: 'a1', state: '../a1-s00000001', size: SIZE }, { message: expect.stringContaining('no state of a workspace') }],
    ['that was never kept', { id: 'a1', state: 'a1-s0000000f', size: SIZE }, { why: 'gone' }],
    ['with another size', { id: 'a1', state: FIRST, size: { ...SIZE, diskGb: 40 } }, { message: expect.stringContaining('and not 40 GB') }],
  ])('refuses one %s before anything is made', async (_what, which, why) => {
    const { vm, states } = await withState();
    await expect(states.look(which)).rejects.toMatchObject(why);
    await expect(states.back(which)).rejects.toMatchObject(why);
    expect(vm.calls().filter(({ args }) => args.includes('--from-snapshot'))).toEqual([]);
  });

  it('refuses one of an older system, and one whose disk has too many parts', async () => {
    const { vm, states } = await withState();
    const group = path.join(vm.dir, 'm', 'snapshots', `vm-${FIRST}`);
    const file = path.join(group, 'group.json');
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace(IMAGE, 'node:older'));
    await expect(states.look({ id: 'a1', state: FIRST, size: SIZE })).rejects.toMatchObject({ why: 'old_rules' });
    fs.writeFileSync(file, text);
    await states.look({ id: 'a1', state: FIRST, size: SIZE });
    const layers = path.join(group, JSON.parse(text).snapshot_id, 'layers');
    for (let i = fs.readdirSync(layers).length; i < 100; i += 1) fs.writeFileSync(path.join(layers, `layer_${i}.qcow2`), '');
    await expect(states.look({ id: 'a1', state: FIRST, size: SIZE })).rejects.toThrow('put together from 100 parts');
  });

  it('is not there when saving was ended or has no room, and the machine still wakes', async () => {
    const vm = await withMachine();
    const states = vm.place.states!;
    vm.goesWrong({ 'snap create': { hang: 1, full: 1 } });
    await expect(states.save(vm.ref, FIRST, NEVER)).rejects.toThrow('No space left');
    expect(kept(vm)).toEqual([]);
    const stop = new AbortController();
    const saving = expect(states.save(vm.ref, FIRST, stop.signal)).rejects.toThrow('It took too long.');
    await until(() => kept(vm).some((name) => name.startsWith('.capture-') && fs.existsSync(path.join(vm.dir, 'm', 'snapshots', name, 'layers'))));
    stop.abort(new Error('It took too long.'));
    await saving;
    // The program does not know of what it has left, and the app deletes that by hand.
    expect(await states.list()).toEqual([]);
    expect(kept(vm)).toEqual([expect.stringMatching(/^\.capture-/), `vm-${FIRST}`]);
    await vm.place.wake(vm.ref);
    await vm.place.off(vm.ref);
    await states.drop(FIRST);
    expect(kept(vm)).toEqual([expect.stringMatching(/^\.capture-/)]);
    await states.save(vm.ref, FIRST, NEVER);
    expect(await states.list()).toEqual([FIRST]);
  });

  it('counts as kept when all of it is there, however the program ended', async () => {
    const vm = await withMachine();
    const states = vm.place.states!;
    vm.goesWrong({ 'snap create': { late: 1, nothing: 1 } });
    await expect(states.save(vm.ref, FIRST, NEVER)).rejects.toThrow('snap create');
    const stop = new AbortController();
    const saving = states.save(vm.ref, FIRST, stop.signal);
    await until(() => stateIn(vm)[vm.ref] !== undefined && 'parent' in stateIn(vm)[vm.ref]!);
    stop.abort(new Error('It took too long.'));
    await saving;
    await states.back({ id: 'a1', state: FIRST, size: SIZE });
  });

  it('goes for itself, and the newer one that grew from it stays whole', async () => {
    const { vm, states } = await withState();
    await states.save(vm.ref, SECOND, NEVER);
    await states.drop(FIRST);
    expect(await states.list()).toEqual([SECOND]);
    expect(kept(vm)).toEqual([`vm-${SECOND}`]);
    const ref = await states.back({ id: 'a1', state: SECOND, size: SIZE });
    expect(fs.readFileSync(path.join(rootOf(vm, ref), 'note.txt'), 'utf8')).toBe('first');
    // Twice is no mistake, and one that does not go is said.
    await states.drop(FIRST);
    vm.goesWrong({ 'snap rm': { nothing: 2 } });
    await expect(states.drop(SECOND)).rejects.toMatchObject({ why: 'stays_on' });
    expect(await states.list()).toEqual([SECOND]);
    await states.drop(SECOND);
    expect(kept(vm)).toEqual([]);
  });

  /** What ended saving has left, of this set-up and of another one in the same folder. */
  function rests(vm: VmHere): void {
    const at = (...names: string[]): string => path.join(vm.dir, 'm', 'snapshots', ...names);
    for (const name of ['.capture-0a1b2c', '.group-new-0a1b2c', 'vm-a1-x-s00000009', 'vm-b2-x-s00000009', 'something else']) {
      fs.mkdirSync(at(name), { recursive: true });
      fs.writeFileSync(at(name, '.group-creating'), '');
    }
    fs.mkdirSync(path.join(vm.root, 'outside'), { recursive: true });
    fs.writeFileSync(path.join(vm.root, 'outside', 'file'), '');
    fs.symlinkSync(path.join(vm.root, 'outside'), at('.capture-link00'));
  }
  const OTHERS = ['.capture-link00', 'something else', 'vm-b2-x-s00000009'];

  it('leaves nothing behind that this app has begun, and what belongs to others stays', async () => {
    const { vm, states } = await withState();
    rests(vm);
    await states.sweep('a1');
    expect(kept(vm)).toEqual([...OTHERS, `vm-${FIRST}`].sort());
    expect(fs.existsSync(path.join(vm.root, 'outside', 'file'))).toBe(true);
    expect(await states.list()).toEqual([FIRST]);
  });

  it('nothing is tidied up while somebody saves, nor when the program does not say what it knows', async () => {
    const { vm, states } = await withState();
    rests(vm);
    const all = kept(vm);
    vm.goesWrong({ 'snap ls': { refuse: 1 } });
    await expect(states.sweep('a1')).rejects.toThrow('is not available');
    expect(kept(vm)).toEqual(all);
    vm.goesWrong({ 'snap create': { hang: 1 } });
    const stop = new AbortController();
    const saving = states.save(vm.ref, SECOND, stop.signal).catch(() => undefined);
    await until(() => kept(vm).includes(`vm-${SECOND}`));
    const now = kept(vm);
    await vm.another().states!.sweep('a1');
    expect(kept(vm)).toEqual(now);
    stop.abort();
    await saving;
    await states.sweep('a1');
    expect(kept(vm)).toEqual([...OTHERS, `vm-${FIRST}`].sort());
  });

  it('nobody asks the program where nothing was ever set up', async () => {
    const vm = vmHere();
    expect(await vm.place.states!.list()).toEqual([]);
    await vm.place.states!.sweep('a1');
    expect(vm.calls()).toEqual([]);
  });
});

describe('the second lock', () => {
  it('is only on a Mac, and nobody claims it elsewhere', async () => {
    const vm = await withMachine();
    expect(vm.place.prepared()!.secondLock).toBe('not_here');
  });

  it.runIf(process.platform !== 'darwin')('is missing where the program does not start in it, and everything goes on without it', async () => {
    await npm();
    // Here there is no `sandbox-exec`, so it goes as on a Mac that does not let the program start.
    const vm = vmHere({ hasLock: true });
    const prepared = await vm.place.prepare();
    expect(prepared).toMatchObject({ secondLock: 'missing', said: expect.stringMatching(/sandbox-exec/) });
    expect(await vm.place.make({ id: 'a1', size: SIZE })).toBe('vm-a1');
  });
});
