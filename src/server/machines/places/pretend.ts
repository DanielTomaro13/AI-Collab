import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { buildScrubbedEnv } from '../../adapters/process-runner.js';
import type { AppConfig } from '../../config.js';
import { helperArgs } from '../helper/start.js';
import { MachineLine } from '../line.js';
import { PlaceTrouble, type MachineFolders, type MachineSettings, type Place, type PlaceStates } from './types.js';

export interface PretendOptions {
  /** Where the folders of the machines lie. */
  dir: string;
  config: Pick<AppConfig, 'providers'>;
  /** False: as if Linux made no groups for the helper. */
  groups?: boolean;
  /** The Node that the helper runs with. */
  node?: string;
}

/**
 * A folder on this computer that behaves like a machine, for tests and for `npm run dev:mock`. There is no wall around it:
 * what runs in it runs here, with the rights of the app. So it exists only where every agent is a made-up one.
 */
export function pretendPlace({ dir, config, groups = true, node = process.execPath }: PretendOptions): Place {
  if (Object.values(config.providers).some(({ transport }) => transport !== 'mock')) {
    throw new Error('A pretend workspace is only for tests and for made-up answers.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(dir);
  const helpers = new Map<string, Set<ChildProcess>>();

  const placeOf = (ref: string): string => {
    if (!/^pretend-[\w-]{1,60}$/.test(ref) || !fs.existsSync(path.join(root, ref, 'settings.json'))) throw new Error('There is no such workspace.');
    return path.join(root, ref);
  };
  /** A file says that it is on, so that a machine outlives the app like a real one. */
  const switchOf = (ref: string): string => path.join(placeOf(ref), 'is-on');
  const folders = (ref: string): MachineFolders => ({ work: path.join(placeOf(ref), 'work'), outputs: path.join(placeOf(ref), 'outputs') });

  function start(ref: string): ChildProcess {
    const place = placeOf(ref);
    const env = buildScrubbedEnv({ HOME: path.join(place, 'home'), TMPDIR: path.join(place, 'tmp') });
    const child = spawn(node, helperArgs(), {
      cwd: place, env: { ...env, ...(groups ? {} : { AI_COLLAB_GROUPS: 'no' }) }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const known = helpers.get(ref) ?? new Set();
    helpers.set(ref, known.add(child));
    child.once('exit', () => known.delete(child));
    child.once('error', () => known.delete(child));
    return child;
  }

  /** What a folder takes. Something may go away while this looks. */
  const sizeOf = (at: string): number => {
    let sum = 0;
    try {
      for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
        const below = path.join(at, entry.name);
        sum += entry.isDirectory() ? sizeOf(below) : (fs.lstatSync(below, { throwIfNoEntry: false })?.size ?? 0);
      }
    } catch {
      return sum;
    }
    return sum;
  };
  /** Nothing is counted for a folder, so a test writes the number here. Like the counter of a real machine it begins again each time. */
  const sentOf = (ref: string): string => path.join(placeOf(ref), 'sent-bytes');

  // A state is a copy of the folder. These lie apart from the machines, and what is not whole has another ending.
  const kept = path.join(root, 'states');
  const HALF = '.part';
  const copying = new Set<string>();
  const stateAt = (state: string): string => {
    if (!/^[\w-]{1,60}-s[0-9a-f]{8}$/.test(state)) throw new Error('This is no state of a workspace.');
    return path.join(kept, state);
  };
  /** All of it or nothing. Without what says how it is now, and without what nobody can copy, like a socket. */
  async function copy(from: string, to: string, signal?: AbortSignal, change?: (at: string) => void): Promise<void> {
    signal?.throwIfAborted();
    const half = path.join(kept, `${path.basename(from.startsWith(kept) ? from : to)}${HALF}${randomBytes(4).toString('hex')}`);
    fs.mkdirSync(kept, { recursive: true });
    copying.add(half);
    try {
      await fs.promises.cp(from, half, {
        recursive: true, preserveTimestamps: true, verbatimSymlinks: true,
        filter: (at) => {
          signal?.throwIfAborted();
          if (at === path.join(from, 'is-on') || at === path.join(from, 'sent-bytes')) return false;
          const stat = fs.lstatSync(at);
          return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
        },
      });
      signal?.throwIfAborted();
      change?.(half);
      fs.renameSync(half, to);
    } catch (error) {
      await removeAt(half);
      throw error;
    } finally {
      copying.delete(half);
    }
  }
  const removeAt = (at: string): Promise<void> => fs.promises.rm(at, { recursive: true, force: true, maxRetries: 3 });
  const settingsIn = (at: string): MachineSettings => JSON.parse(fs.readFileSync(path.join(at, 'settings.json'), 'utf8')) as MachineSettings;

  const states: PlaceStates = {
    async save(ref, state, signal) {
      const from = placeOf(ref);
      const to = stateAt(state);
      if (!ref.startsWith(`pretend-${state.replace(/-s[0-9a-f]{8}$/, '')}`)) throw new Error('This is no state of that workspace.');
      if (fs.existsSync(switchOf(ref))) throw new Error('A workspace is kept only while it is off.');
      if (fs.existsSync(to)) throw new Error('This state is already there.');
      await copy(from, to, signal);
    },

    async look({ id, state, size }) {
      const from = stateAt(state);
      if (!state.startsWith(`${id}-s`)) throw new Error('This is no state of that workspace.');
      if (!fs.existsSync(from)) throw new PlaceTrouble('gone', 'This is not kept any more.');
      if (settingsIn(from).size.diskGb !== size.diskGb) throw new Error('It was not as large then.');
    },

    async back(o) {
      const { id, state, size, signal } = o;
      await states.look(o);
      const ref = `pretend-${id.slice(0, 49)}-b${randomBytes(4).toString('hex')}`;
      await copy(stateAt(state), path.join(root, ref), signal, (at) =>
        fs.writeFileSync(path.join(at, 'settings.json'), JSON.stringify({ ...settingsIn(at), size } satisfies MachineSettings)));
      return ref;
    },

    drop: (state) => removeAt(stateAt(state)),
    list: async () => (fs.existsSync(kept) ? fs.readdirSync(kept).filter((name) => !name.includes(HALF)) : []),
    bytes: async (state) => sizeOf(stateAt(state)),
    async sweep(tag) {
      if (!fs.existsSync(kept)) return;
      const halves = fs.readdirSync(kept).filter((name) => name.startsWith(`${tag}-`) && name.includes(HALF) && !copying.has(path.join(kept, name)));
      for (const name of halves) await removeAt(path.join(kept, name));
    },
  };

  const place: Place = {
    kind: 'pretend',
    states,
    check: async () => ({ isPossible: true }),

    async make({ id, size }, say) {
      const ref = `pretend-${id.replace(/[^\w-]/g, '-').slice(0, 60)}`;
      const at = path.join(root, ref);
      say?.({ at: 'start' });
      fs.mkdirSync(at);
      for (const name of ['work', 'outputs', 'home', 'tmp']) fs.mkdirSync(path.join(at, name));
      fs.writeFileSync(path.join(at, 'settings.json'), JSON.stringify({ size, image: 'pretend', rules: [] } satisfies MachineSettings));
      return ref;
    },

    settings: async (ref) => settingsIn(placeOf(ref)),
    folders,

    async wake(ref) {
      if (!fs.existsSync(switchOf(ref))) fs.rmSync(sentOf(ref), { force: true });
      fs.writeFileSync(switchOf(ref), '');
    },

    async off(ref) {
      if (!fs.existsSync(switchOf(ref))) return;
      const running = [...(helpers.get(ref) ?? [])].filter((child) => child.exitCode === null && child.signalCode === null);
      await Promise.all(running.map((child) => (child.kill('SIGKILL'), once(child, 'exit'))));
      // A real machine takes everything along when it goes off. Here a new helper ends what the others have left, before it answers.
      await (await MachineLine.open(start(ref), folders(ref))).close();
      fs.rmSync(switchOf(ref), { force: true });
    },

    async remove(ref) {
      const at = placeOf(ref);
      await place.off(ref);
      fs.rmSync(at, { recursive: true, force: true, maxRetries: 3 });
    },

    bytes: async (ref) => sizeOf(placeOf(ref)),
    async sent(ref) {
      const sent = sentOf(ref);
      return fs.existsSync(sent) ? Number(fs.readFileSync(sent, 'utf8')) || 0 : 0;
    },

    list: async () =>
      fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('pretend-'))
        .map(({ name }) => ({ ref: name, isOn: fs.existsSync(path.join(root, name, 'is-on')) })),

    /** The program of the real place starts a machine that is off when somebody runs something in it. So does this one. */
    line(ref) {
      fs.writeFileSync(switchOf(ref), '');
      return start(ref);
    },
  };
  return place;
}
