import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import { MACHINE_LIMITS, MACHINE_SIZES, whyClosed, type MachineSize, type WallCheck } from '../../../shared/machines.js';
import { CLOSED_IPV4 } from '../../security/private-address.js';
import { AllowedVersions, type Allowed, type AllowedOptions } from '../allowed.js';
import { helperArgs } from '../helper/start.js';
import { Msb, MsbFailed, type MsbOptions } from '../msb.js';
import { freeBytes, LINUX, MSB_VERSION, NEEDED_BYTES, prepare, systemOf, thisComputer, whatIsMissing, type Computer, type PrepareOptions } from '../prepare.js';
import { bringUp, bytesOnDisk, isItself, machineDir, programFile, readPrepared, removeFolder, removeTree, vmFolder, type Prepared, type VmFolder } from '../vm-folder.js';
import { checkedFor, networkNow, tryWall, wallCheck, type NetworkNow, type WallOptions } from '../wall-check.js';
import { PlaceTrouble, type MachineSettings, type MakeStep, type Place, type PlaceStates, type StateToGoTo } from './types.js';

/**
 * A small computer inside this one, with a kernel of its own, run by microsandbox. Whatever that program says about itself
 * is looked at afterwards: a machine counts as made, on, off or gone only when the list says so.
 */

/**
 * What a machine may reach. The first rule that fits decides, so the name server comes first: it may have a private
 * address. No other computer has a new address (IPv6) for it, and no mail leaves from here.
 */
export const NETWORK_RULES: readonly string[] = [
  'allow@dns',
  'deny@[::/0]',
  ...CLOSED_IPV4.map((range) => `deny@${range}`),
  ...[25, 465, 587].map((port) => `deny@any:tcp:${port}`),
];
/** The same as the program writes them down. It adds the last two itself. */
const NAMES_RULE = 'allow@host:udp+tcp:53';
const WRITTEN_RULES: readonly string[] = [NAMES_RULE, ...NETWORK_RULES.slice(1).map((rule) => rule.replace(/[[\]]/g, '')), NAMES_RULE, 'allow@public'];

const MOST_CONNECTIONS = 256;
const GB = 1024 ** 3;
const NODE = '/usr/local/bin/node';

export interface NewMachine {
  ref: string;
  image: string;
  size: MachineSize;
}

/**
 * How every machine is made, and the only place that says so. Never in here: folders of this computer, ports, sockets,
 * keys, a proxy, a look into encrypted traffic, rules by name, and whatever the program itself calls dangerous.
 */
export const flagsFor = ({ ref, image, size }: NewMachine): string[] => [image, '--name', ref, ...wallFlags(size)];

/** The name of the only one in a group. Each state has a group of its own, so that each can be deleted for itself. */
const MEMBER = 's';
/** For one that is made from a state. The program would take what is missing here from the state, so nothing is missing. */
export const flagsBack = (group: string, { ref, size }: NewMachine): string[] =>
  ['--from-snapshot', group, '--checkpoint', MEMBER, '--name', ref, ...wallFlags(size)];

/** The same for all of them, wherever their disk comes from. */
function wallFlags(size: MachineSize): string[] {
  return [
    // What "Prepare" has not loaded is not loaded now.
    '--pull', 'never',
    '--cpus', String(size.processors),
    '--memory', `${size.memoryMb}M`,
    '--root-disk', `${size.diskGb}G`,
    '--deployment-profile', 'multi-tenant',
    '--idle-timeout', `${MACHINE_LIMITS.idleMs / 60_000}m`,
    '--max-duration', `${MACHINE_LIMITS.longestAwakeMs / 3_600_000}h`,
    '--max-tcp-connections', String(MOST_CONNECTIONS),
    '--net', 'public',
    '--net-rule', NETWORK_RULES.join(','),
    // Installing works at once: Debian neither asks questions nor refuses pip.
    '-e', 'PIP_BREAK_SYSTEM_PACKAGES=1',
    '-e', 'DEBIAN_FRONTEND=noninteractive',
  ];
}

const count = z.number().int().min(0);
const RuleSchema = z.object({
  action: z.string(),
  direction: z.string(),
  destination: z.union([z.string(), z.record(z.string(), z.string())]),
  protocols: z.array(z.string()),
  ports: z.array(z.object({ start: count, end: count })),
});
const ConfigSchema = z.object({
  image: z.object({ Oci: z.object({ reference: z.string(), root_disk: z.object({ kind: z.string(), size_mib: count }) }) }),
  manifest_digest: z.string(),
  resources: z.object({ cpus: count, max_cpus: count, memory_mib: count, max_memory_mib: count }),
  lifecycle: z.object({ ephemeral: z.boolean(), idle_timeout_secs: count.nullable(), max_duration_secs: count.nullable() }),
  deployment_profile: z.string(),
  network: z.object({
    enabled: z.boolean(),
    strict: z.boolean(),
    max_connections: count.nullable(),
    dns: z.object({ nameservers: z.array(z.unknown()), rebind_protection: z.boolean() }),
    policy: z.object({ default_egress: z.string(), rules: z.array(RuleSchema) }),
    ports: z.array(z.unknown()),
    secrets: z.object({ secrets: z.array(z.unknown()) }),
    tls: z.object({ enabled: z.boolean() }),
    trust_host_cas: z.boolean(),
  }),
  mounts: z.array(z.unknown()),
  patches: z.array(z.unknown()),
});
type Config = z.infer<typeof ConfigSchema>;
const InspectSchema = z.object({ config: ConfigSchema, active_config: ConfigSchema.nullish() });

function ruleText({ action, direction, destination, protocols, ports }: z.infer<typeof RuleSchema>): string {
  const to = typeof destination === 'string' ? destination : Object.values(destination).join('+');
  const at = ports.map(({ start, end }) => (start === end ? start : `${start}-${end}`)).join('+');
  return `${direction === 'egress' ? '' : `${direction}:`}${action}@${to}${protocols.length > 0 || at ? `:${protocols.join('+')}:${at}` : ''}`;
}

/** Everything about the wall and the limits of a machine, in words that can be compared. */
const wallOf = ({ lifecycle, deployment_profile, network, mounts, patches }: Config) => ({
  profile: deployment_profile,
  clocks: [lifecycle.ephemeral, lifecycle.idle_timeout_secs, lifecycle.max_duration_secs],
  network: [network.enabled, network.strict, network.policy.default_egress, network.max_connections],
  rules: network.policy.rules.map(ruleText),
  names: [network.dns.rebind_protection, ...network.dns.nameservers],
  'ports, keys and trust': [network.ports, network.secrets.secrets, network.tls.enabled, network.trust_host_cas],
  'shared folders': [mounts, patches],
});
const WANTED_WALL: ReturnType<typeof wallOf> = {
  profile: 'multi_tenant',
  clocks: [false, MACHINE_LIMITS.idleMs / 1_000, MACHINE_LIMITS.longestAwakeMs / 1_000],
  network: [true, true, 'deny', MOST_CONNECTIONS],
  rules: [...WRITTEN_RULES],
  names: [true],
  'ports, keys and trust': [[], [], false, false],
  'shared folders': [[], []],
};

const settingsOf = ({ image, resources, network }: Config): MachineSettings => ({
  size: { processors: resources.cpus, memoryMb: resources.memory_mib, diskGb: image.Oci.root_disk.size_mib / 1024 },
  image: image.Oci.reference,
  rules: network.policy.rules.map(ruleText),
});

/** What is not as `flagsFor` makes it. */
export function whatDiffers(inspected: string, wanted?: NewMachine): string[] {
  const { config, active_config } = InspectSchema.parse(JSON.parse(inspected));
  const differs = new Set<string>();
  for (const one of active_config ? [config, active_config] : [config]) {
    const wall = wallOf(one);
    for (const [name, value] of Object.entries(WANTED_WALL)) if (!isDeepStrictEqual(wall[name as keyof typeof wall], value)) differs.add(name);
    if (!Object.values(LINUX.chips).some(({ digest }) => digest === one.manifest_digest)) differs.add('image');
    if (!wanted) continue;
    const { size, image } = settingsOf(one);
    if (image !== wanted.image) differs.add('image');
    if (!isDeepStrictEqual(size, { ...wanted.size }) || one.resources.max_cpus !== size.processors || one.resources.max_memory_mib !== size.memoryMb) differs.add('size');
  }
  return [...differs];
}

const CountedSchema = z.tuple([z.object({ net_tx_bytes: count })]);
const ListSchema = z.array(z.object({ name: z.string(), status: z.string() }));
/** Everything else counts as on. */
const OFF = ['Stopped', 'Crashed', 'Created'];
/** Those of conversations. The others are tried and deleted within a minute. */
const OWN = /^vm-[A-Za-z0-9][\w.-]{0,79}$/;
const TRIED = /^try-(\d+)-[0-9a-f]{8}$/;
/** What a state is called here: `<machine>-s<8 letters>`, and its group like a machine. */
const STATE = /^([A-Za-z0-9][\w.-]{0,68})-s[0-9a-f]{8}$/;
const groupOf = (state: string): string => {
  if (!STATE.test(state)) throw new Error('This is no state of a workspace.');
  return `vm-${state}`;
};
/** Left where saving was ended. The program works in these until a state is whole, and never comes back to them. */
const LEFT = /^\.(?:capture|group-new)-/;
const GroupsSchema = z.array(z.object({ name: z.string() }));
const KeptSchema = z.tuple([
  z.object({
    name: z.literal(MEMBER), scope: z.literal('disk'), availability: z.literal('ready'), image_ref: z.string(), size_bytes: count,
    snapshot_id: z.string().regex(/^snap_[0-9a-f]+$/),
  }),
]);
type Kept = z.infer<typeof KeptSchema>[0];

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Long enough for a slow computer. Nobody waits so long for one that works. */
const MAKE_MS = 120_000;
const START_MS = 60_000;
const LOOK_MS = 20_000;
const SHORT_LOOK_MS = 3_000;
/** Goal for all of a stop: three seconds, also when nothing answers. */
const STOP_POLITE_MS = 3_000;
const STOP_HARD_MS = 5_000;

export interface VmOptions {
  /** `config.paths.machinesDir`. */
  machinesDir: string;
  /** For the second lock: what else it closes, besides the home folder. */
  appDataDir: string;
  repoDir: string;
  /** Where a company proxy is, for loading only. */
  network?: Readonly<Record<string, string>>;
  logger?: { warn(event: string, details: Record<string, unknown>): void };
  tests?: VmTestOptions;
}

export interface VmTestOptions extends Pick<PrepareOptions, 'program' | 'images'>, Pick<AllowedOptions, 'read'>, Pick<WallOptions, 'mail' | 'waitMs'> {
  computer?: Computer;
  freeBytes?: () => number;
  networkNow?: () => Promise<NetworkNow>;
  hasLock?: boolean;
  /** For a computer that only pretends to have virtualization: all limits so many times longer. */
  slower?: number;
}

/** What only this place has. */
export interface VmPlace extends Place {
  readonly kind: 'vm';
  readonly folder: VmFolder;
  /** Null: nothing was ever prepared in this folder. */
  prepared(): Prepared | null;
  /** The program is here, and it is the one that this version of the app wants. If not, "Prepare" brings it. */
  isReady(): boolean;
  /** Asks now, also when nothing is set up yet. For the owner who is about to load it. */
  assertMayLoad(): Promise<void>;
  /** Loads what is missing and tries it. Can be done again at any time. After an abort nothing stays that was not there before. */
  prepare(say?: (step: MakeStep) => void, signal?: AbortSignal): Promise<Prepared>;
  checkWall(before?: WallCheck | null, signal?: AbortSignal): Promise<WallCheck>;
  /**
   * Belongs before each start. Looks whether this version is still allowed, and tries the wall again when something about it
   * has changed. `wall` is what to keep, `words` why nothing may start.
   */
  mayStart(wall: WallCheck | null): Promise<{ words: string | null; wall: WallCheck | null }>;
  /** Asks at most once a day, and nobody as long as nothing is set up. */
  lookAtVersion(): Promise<Allowed>;
  /** What the machine takes on the disk of this computer. */
  bytes(ref: string): Promise<number>;
  /** What it has sent since it was switched on, counted outside. Null when nobody can say. */
  sent(ref: string): Promise<number | null>;
  /** Deletes all machines, the program and the folder. */
  removeAll(): Promise<void>;
}

export function vmPlace(options: VmOptions): VmPlace {
  const { appDataDir, repoDir, network, logger, tests = {} } = options;
  const folder = vmFolder(options.machinesDir);
  const slower = tests.slower ?? 1;
  const allowed = new AllowedVersions({ folder, version: MSB_VERSION, network, read: tests.read });
  const lock: MsbOptions['lock'] = (tests.hasLock ?? process.platform === 'darwin') ? { appDataDir, repoDir } : null;
  const free = tests.freeBytes ?? (() => freeBytes(folder));

  /** Only a machine that was woken gets a line, because a command alone would switch it on as well. */
  const awake = new Set<string>();
  const lines = new Map<string, Set<ChildProcess>>();
  const waking = new Map<string, { stop: AbortController; isOver: Promise<unknown> }>();
  const counting = new Map<string, Promise<number>>();
  /** Whoever prepares, tries or deletes everything does it alone. */
  let turn: Promise<unknown> = Promise.resolve();
  const alone = <T>(what: () => Promise<T>): Promise<T> => {
    const done = turn.then(what);
    turn = done.catch(() => undefined);
    return done;
  };

  const readyNow = (): Prepared | null => {
    const prepared = readPrepared(folder);
    return prepared?.version === MSB_VERSION && fs.existsSync(programFile(folder)) ? prepared : null;
  };
  const ready = (): Prepared => {
    const prepared = readyNow();
    if (!prepared) throw new PlaceTrouble('not_set_up', 'Workspaces are not set up on this computer. On your Mac: `npm run workspaces`');
    return prepared;
  };
  const msbNow = (): Msb => new Msb({ folder, network, lock: ready().secondLock === 'on' ? lock : null });
  const within = (ms: number, signal?: AbortSignal) => ({ limitMs: ms * slower, signal });

  const listAll = async (msb: Msb, ms = LOOK_MS): Promise<{ name: string; isOn: boolean }[]> => {
    const out = await msb.must(['ls', '--format', 'json'], within(ms));
    return ListSchema.parse(JSON.parse(out)).map(({ name, status }) => ({ name, isOn: !OFF.includes(status) }));
  };
  const find = async (msb: Msb, name: string) => (await listAll(msb)).find((one) => one.name === name);

  /** Makes one that is on, and only when it is exactly as it was asked for. */
  async function create(msb: Msb, machine: NewMachine, signal?: AbortSignal, flags = flagsFor(machine)): Promise<void> {
    try {
      await msb.must(['create', ...flags], within(MAKE_MS, signal));
      if (!(await find(msb, machine.ref))?.isOn) throw new MsbFailed('create', 'it says that all is well, and there is no machine that is on');
      const differs = whatDiffers(await msb.must(['inspect', machine.ref, '--format', 'json'], within(LOOK_MS, signal)), machine);
      if (differs.length > 0) throw new MsbFailed('create', `not as it was asked for: ${differs.join(', ')}`);
    } catch (error) {
      await destroy(msb, machine.ref).catch((why: unknown) => logger?.warn('workspace_not_deleted', { ref: machine.ref, error: String(why) }));
      signal?.throwIfAborted();
      throw new PlaceTrouble('does_not_start', 'The workspace could not be made.', error);
    }
  }

  /** One line for each program that runs on this computer now: its number and its command. */
  const commandsNow = async (): Promise<string[]> =>
    (await promisify(execFile)('/bin/ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 16 * 1024 ** 2 })).stdout.split('\n');

  /** The processes that are machines. Their path and their name stand in their command. */
  async function processesOf(ref: string | null): Promise<number[]> {
    return (await commandsNow()).flatMap((line) => {
      const [, pid, command = ''] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
      const isMachine = command.startsWith(`${programFile(folder)} machine `) && (ref === null || ` ${command} `.includes(` --name ${ref} `));
      return pid && isMachine ? [Number(pid)] : [];
    });
  }

  /** Without the program, which may hang itself. True: there were some, and none is left. */
  async function endProcesses(ref: string | null): Promise<boolean> {
    const all = await processesOf(ref);
    for (const pid of all) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It has just ended.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    return all.length > 0 && (await processesOf(ref)).length === 0;
  }

  /** First politely, then not, and at the end without the program. What it says about it is not asked, only what is there. */
  async function switchOff(msb: Msb, ref: string): Promise<void> {
    const isOff = (): Promise<boolean | null> =>
      listAll(msb, SHORT_LOOK_MS).then((all) => !all.some(({ name, isOn }) => name === ref && isOn), () => null);
    const { err: polite } = await msb.run(['stop', '-t', String(Math.ceil(slower)), ref], within(STOP_POLITE_MS));
    if (await isOff()) return emptyLogs(ref);
    const { err: hard } = await msb.run(['stop', '--force', ref], within(STOP_HARD_MS));
    if (await isOff()) return emptyLogs(ref);
    if ((await endProcesses(ref)) || (await isOff())) return emptyLogs(ref);
    throw new PlaceTrouble('stays_on', 'The workspace could not be switched off. Restarting your Mac does it.', new MsbFailed('stop', `${polite} ${hard}`));
  }

  /**
   * The program writes down everything that goes over the line, and there is no switch for it. It goes on without when it
   * cannot open that file. So a folder stands in its place, and whatever was written before that is deleted.
   */
  function emptyLogs(ref: string): void {
    const logs = path.join(machineDir(folder, ref), 'logs');
    if (!isItself(logs)) return;
    for (const name of fs.readdirSync(logs)) fs.rmSync(path.join(logs, name), { recursive: true, force: true });
    fs.mkdirSync(path.join(logs, 'exec.log'), { mode: 0o500 });
  }

  async function destroy(msb: Msb, ref: string): Promise<void> {
    if ((await find(msb, ref))?.isOn) await switchOff(msb, ref);
    if (await find(msb, ref)) {
      let ran = await msb.run(['rm', ref], within(LOOK_MS));
      if (ran.code !== 0) {
        // It cannot delete folders that lie very deep in each other.
        await bringUp(machineDir(folder, ref));
        ran = await msb.run(['rm', ref], within(LOOK_MS));
      }
      if (await find(msb, ref)) throw new PlaceTrouble('stays_on', 'The workspace could not be deleted.', new MsbFailed('rm', ran.err));
    }
    await removeTree(machineDir(folder, ref));
  }

  const inside = (msb: Msb, ref: string, args: readonly string[], ms: number, signal?: AbortSignal): Promise<string> =>
    msb.must(['exec', '--no-stdin', ref, '--', NODE, ...args], within(ms, signal));

  /** A small one from the clean image, for as long as somebody needs it. One that a crash has left goes before. */
  async function withNew<T>(msb: Msb, image: string, signal: AbortSignal | undefined, use: (ref: string) => Promise<T>): Promise<T> {
    for (const { name } of await listAll(msb)) {
      const pid = Number(TRIED.exec(name)?.[1]);
      // The page on the Mac and the app are two processes, and both may try something.
      if (pid && (pid === process.pid || !isRunning(pid))) await destroy(msb, name);
    }
    const ref = `try-${process.pid}-${randomBytes(4).toString('hex')}`;
    await create(msb, { ref, image, size: { processors: MACHINE_SIZES.processors.least, memoryMb: 1_024, diskGb: 2 } }, signal);
    try {
      return await use(ref);
    } finally {
      await destroy(msb, ref);
    }
  }

  /** Everything that a workspace does in its life: it works, sleeps, wakes and works again. */
  async function tryOne(msb: Msb, image: string, signal?: AbortSignal): Promise<{ hasInternet: boolean }> {
    return withNew(msb, image, signal, async (ref) => {
      const look = `fetch('https://registry.npmjs.org/-/ping', { signal: AbortSignal.timeout(${10_000 * slower}) }).then(() => 'yes', () => 'no').then((word) => { console.log(word); process.exit(0); })`;
      const hasInternet = (await inside(msb, ref, ['-e', look], 20_000, signal)).trim() === 'yes';
      await switchOff(msb, ref);
      await msb.must(['start', ref], within(START_MS, signal));
      // A command would wake it as well, but nobody is to depend on that.
      if (!(await find(msb, ref))?.isOn) throw new MsbFailed('start', 'it says that all is well, and the machine is off');
      if ((await inside(msb, ref, ['-p', '6 * 7'], 20_000, signal)).trim() !== '42') throw new MsbFailed('exec', 'the machine does not answer after it has slept');
      return { hasInternet };
    });
  }

  const assertOwn = (ref: string): void => {
    if (!OWN.test(ref)) throw new Error('This is no workspace of a conversation.');
  };
  const known = async (msb: Msb, ref: string): Promise<{ name: string; isOn: boolean }> => {
    assertOwn(ref);
    const one = await find(msb, ref);
    if (!one) throw new PlaceTrouble('gone', 'This workspace is not there any more.');
    return one;
  };
  const inspect = (msb: Msb, ref: string): Promise<string> => msb.must(['inspect', ref, '--format', 'json'], within(LOOK_MS));

  // States

  const snapshots = path.join(folder.state, 'snapshots');
  const groups = async (msb: Msb): Promise<string[]> =>
    GroupsSchema.parse(JSON.parse(await msb.must(['snap', 'ls', '--format', 'json'], within(LOOK_MS)))).map(({ name }) => name);
  /** What the program says about the one in a group. Rejects when there is none, or when it is not whole. */
  const keptIn = async (msb: Msb, group: string, ms = LOOK_MS): Promise<Kept> =>
    KeptSchema.parse(JSON.parse(await msb.must(['snap', 'ls', group, '--format', 'json'], within(ms))))[0];

  /** The program does not delete what it has not finished. Only folders of its own, and never what lies behind a link. */
  async function removeKept(name: string): Promise<void> {
    const at = path.join(snapshots, name);
    if (isItself(at)) await removeTree(at);
  }

  async function mayReturn(msb: Msb, { id, state, size }: StateToGoTo): Promise<{ group: string; machine: NewMachine }> {
    const group = groupOf(state);
    const machine: NewMachine = { ref: `vm-${id}-b${randomBytes(4).toString('hex')}`, image: ready().image, size };
    if (STATE.exec(state)![1] !== id || !OWN.test(machine.ref)) throw new Error('This is no state of that workspace.');
    if (!(await groups(msb)).includes(group)) throw new PlaceTrouble('gone', 'This is not kept any more.');
    const kept = await keptIn(msb, group);
    if (kept.image_ref !== machine.image) throw new PlaceTrouble('old_rules', 'This was kept with an older version of the workspace.');
    if (kept.size_bytes !== size.diskGb * GB) throw new MsbFailed('snap ls', `its disk has ${kept.size_bytes} bytes, and not ${size.diskGb} GB`);
    const parts = (await fs.promises.readdir(path.join(snapshots, group, kept.snapshot_id, 'layers'))).length;
    if (parts >= MACHINE_LIMITS.mostLayers) throw new MsbFailed('snap ls', `its disk is put together from ${parts} parts`);
    return { group, machine };
  }

  const states: PlaceStates = {
    async save(ref, state, signal) {
      const group = groupOf(state);
      const of = `vm-${STATE.exec(state)![1]}`;
      if (ref !== of && !(ref.startsWith(`${of}-b`) && /^[0-9a-f]{8}$/.test(ref.slice(of.length + 2)))) throw new Error('This is no state of that workspace.');
      const msb = msbNow();
      // It would work as well, but each time its disk would get one more part.
      if ((await known(msb, ref)).isOn) throw new Error('A workspace is kept only while it is off.');
      signal.throwIfAborted();
      const { err } = await msb.run(['snap', 'create', group, '--sandbox', ref, '--name', MEMBER, '-q'], within(MAKE_MS, signal));
      // It can be whole although the program was ended. How that ended says nothing, only what is there now.
      const isKept = await keptIn(msb, group, signal.aborted ? SHORT_LOOK_MS : LOOK_MS).then(() => true, () => false);
      if (isKept) return;
      signal.throwIfAborted();
      throw new MsbFailed('snap create', err);
    },

    look: async (o) => void (await mayReturn(msbNow(), o)),

    async back(o) {
      const { signal } = o;
      assertAllowed();
      const msb = msbNow();
      const { group, machine } = await mayReturn(msb, o);
      signal?.throwIfAborted();
      await create(msb, machine, signal, flagsBack(group, machine));
      try {
        await switchOff(msb, machine.ref);
      } catch (error) {
        await destroy(msb, machine.ref).catch(() => undefined);
        throw error;
      }
      return machine.ref;
    },

    async drop(state) {
      const group = groupOf(state);
      const msb = msbNow();
      if ((await groups(msb)).includes(group)) {
        // Newer ones may have grown from it. They are whole without it. With `-q` nobody would hear why it refuses.
        const one = await msb.run(['snap', 'rm', group, '--checkpoint', MEMBER, '--force'], within(LOOK_MS));
        const all = await msb.run(['snap', 'rm', group, '--all'], within(LOOK_MS));
        if ((await groups(msb)).includes(group)) {
          throw new PlaceTrouble('stays_on', 'What was kept of the workspace could not be deleted.', new MsbFailed('snap rm', `${one.err} ${all.err}`));
        }
      }
      await removeKept(group);
    },

    async list() {
      if (!readPrepared(folder)) return [];
      return (await groups(msbNow())).map((name) => name.slice('vm-'.length)).filter((state, i, all) => STATE.test(state) && all.indexOf(state) === i);
    },

    bytes: (state) => bytesOnDisk(path.join(snapshots, groupOf(state))),

    async sweep(tag) {
      if (!readPrepared(folder) || !isItself(snapshots)) return;
      const isOurs = (name: string): boolean => name.startsWith(`vm-${tag}-`) && STATE.test(name.slice('vm-'.length));
      const found = (await fs.promises.readdir(snapshots)).filter((name) => LEFT.test(name) || isOurs(name));
      // What lies there while nobody saves belongs to nobody. Another AI-Collab may use the same folder, and be saving now.
      if (found.length === 0 || (await commandsNow()).some((command) => command.includes(`${programFile(folder)} snap create `))) return;
      const whole = await groups(msbNow());
      for (const name of found) if (!whole.includes(name)) await removeKept(name);
    },
  };

  /** So much of the disk as this computer has to give. */
  function fitted(size: MachineSize): MachineSize {
    const room = Math.floor((free() - MACHINE_LIMITS.leastFreeBytes) / GB);
    if (room < MACHINE_SIZES.diskGb.least) {
      throw new PlaceTrouble('space', `It needs ${NEEDED_BYTES / GB} GB of free space. There are ${Math.floor(free() / GB)}.`);
    }
    return { ...size, diskGb: Math.min(size.diskGb, room) };
  }

  function assertAllowed(): void {
    if (!allowed.known().isAllowed) throw new PlaceTrouble('old_program', OLD_PROGRAM);
  }

  const place: VmPlace = {
    kind: 'vm',
    folder,
    states,
    prepared: () => readPrepared(folder),
    isReady: () => readyNow() !== null,

    async check() {
      // Once everything is here, a new machine asks for its room itself.
      return whatIsMissing(folder, tests.computer ?? (await thisComputer()), readPrepared(folder) ? Infinity : free());
    },

    async assertMayLoad() {
      await allowed.look();
      assertAllowed();
    },

    prepare: (say, signal) =>
      alone(async () => {
        const computer = tests.computer ?? (await thisComputer());
        const system = systemOf(computer);
        if (!system) throw new PlaceTrouble('program', 'The program that runs the workspaces does not exist for this computer.');
        return prepare({ folder, network, lock, system, tryOne, say, signal, program: tests.program, images: tests.images });
      }),

    checkWall: (before = null, signal) =>
      alone(async () => {
        const msb = msbNow();
        const now = await (tests.networkNow ?? networkNow)();
        const waitMs = (tests.waitMs ?? 5_000) * slower;
        try {
          const lines = await withNew(msb, ready().image, signal, (ref) =>
            tryWall({ inside: (args) => inside(msb, ref, args, 3 * 5_000, signal), network: now, mail: tests.mail, waitMs }));
          return wallCheck(lines, checkedFor(now, MSB_VERSION, NETWORK_RULES), before);
        } catch (error) {
          signal?.throwIfAborted();
          throw new PlaceTrouble('does_not_start', 'Nobody could check whether the workspace is closed off, so it stays closed. Try again.', error);
        }
      }),

    async mayStart(wall) {
      try {
        ready();
        if (!(await allowed.look()).isAllowed) return { words: OLD_PROGRAM, wall };
        const now = await (tests.networkNow ?? networkNow)();
        const isFresh = wall?.checkedFor === checkedFor(now, MSB_VERSION, NETWORK_RULES);
        const checked = isFresh ? wall : await place.checkWall(wall);
        return { words: whyClosed(checked), wall: checked };
      } catch (error) {
        if (!(error instanceof PlaceTrouble)) throw error;
        return { words: error.message, wall };
      }
    },

    lookAtVersion: async () => (readPrepared(folder) ? allowed.lookDaily() : allowed.known()),

    async make({ id, size }, say) {
      const ref = `vm-${id}`;
      if (!OWN.test(ref)) throw new Error('This is no id of a workspace.');
      const { image } = ready();
      assertAllowed();
      const msb = msbNow();
      say?.({ at: 'start' });
      if (await find(msb, ref)) throw new Error('There is already such a workspace.');
      await create(msb, { ref, image, size: fitted(size) });
      try {
        await switchOff(msb, ref);
      } catch (error) {
        await destroy(msb, ref).catch(() => undefined);
        throw error;
      }
      return ref;
    },

    async settings(ref) {
      const msb = msbNow();
      await known(msb, ref);
      return settingsOf(InspectSchema.parse(JSON.parse(await inspect(msb, ref))).config);
    },

    folders: () => ({ work: '/work', outputs: '/var/lib/ai-collab/outputs' }),

    async wake(ref) {
      const msb = msbNow();
      const { isOn } = await known(msb, ref);
      assertAllowed();
      if (awake.has(ref) && isOn) return;
      if (whatDiffers(await inspect(msb, ref)).length > 0) {
        throw new PlaceTrouble('old_rules', 'This workspace was made with older rules, so it stays closed. Start fresh, and it gets the new ones.');
      }
      // Somebody has left it on. What runs in it belongs to nobody.
      if (isOn) await switchOff(msb, ref);
      const stop = new AbortController();
      const starting = msb.run(['start', ref], within(START_MS, stop.signal));
      waking.set(ref, { stop, isOver: starting });
      const { err } = await starting.finally(() => waking.delete(ref));
      const isOnNow = (await find(msb, ref))?.isOn;
      stop.signal.throwIfAborted();
      if (!isOnNow) throw new PlaceTrouble('does_not_start', 'The workspace does not start.', new MsbFailed('start', err));
      awake.add(ref);
    },

    async off(ref) {
      assertOwn(ref);
      awake.delete(ref);
      const begun = waking.get(ref);
      begun?.stop.abort(new Error('It was switched off.'));
      await begun?.isOver;
      // A command that comes too late would switch it on again.
      for (const child of lines.get(ref) ?? []) child.kill('SIGKILL');
      // On the page on the Mac somebody has deleted everything, and that ends them all.
      if (!fs.existsSync(folder.dir)) return;
      const msb = msbNow();
      if ((await find(msb, ref).catch(() => ({ isOn: true })))?.isOn) await switchOff(msb, ref);
    },

    async remove(ref) {
      await place.off(ref);
      await destroy(msbNow(), ref);
    },

    async list() {
      if (!readPrepared(folder)) return [];
      return (await listAll(msbNow())).filter(({ name }) => OWN.test(name)).map(({ name, isOn }) => ({ ref: name, isOn }));
    },

    async bytes(ref) {
      assertOwn(ref);
      // Whoever asks again while it is still being counted gets the same answer.
      const count = counting.get(ref) ?? bytesOnDisk(machineDir(folder, ref)).finally(() => counting.delete(ref));
      counting.set(ref, count);
      return count;
    },

    async sent(ref) {
      assertOwn(ref);
      const { code, out } = await msbNow().run(['metrics', ref, '--format', 'json'], within(SHORT_LOOK_MS));
      try {
        return code === 0 ? CountedSchema.parse([JSON.parse(out)].flat())[0].net_tx_bytes : null;
      } catch {
        return null;
      }
    },

    line(ref) {
      if (!awake.has(ref)) throw new Error('This workspace is asleep.');
      const child = msbNow().start(['exec', '--stream', ref, '--', NODE, ...helperArgs()], 'pipe');
      const known = lines.get(ref) ?? new Set();
      lines.set(ref, known.add(child));
      const gone = (): void => void known.delete(child);
      child.once('exit', gone);
      child.once('error', gone);
      return child;
    },

    removeAll: () =>
      alone(async () => {
        awake.clear();
        for (const all of lines.values()) for (const child of all) child.kill('SIGKILL');
        const msb = new Msb({ folder, lock: null });
        const all = await listAll(msb).catch(() => []);
        for (const { name } of all) await destroy(msb, name).catch((error: unknown) => logger?.warn('workspace_not_deleted', { ref: name, error: String(error) }));
        // Also when the program is broken: nothing goes on whose folder is gone.
        await endProcesses(null);
        await removeFolder(folder);
      }),
  };
  return place;
}

const OLD_PROGRAM = 'The program that runs the workspace needs an update first. On your Mac: `npm run workspaces`';
