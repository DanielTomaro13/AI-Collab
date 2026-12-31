import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { buildScrubbedEnv } from '../../adapters/process-runner.js';
import type { AppConfig } from '../../config.js';
import { helperArgs } from '../helper/start.js';
import { MachineLine } from '../line.js';
import type { MachineFolders, MachineSettings, Place } from './types.js';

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

  const place: Place = {
    kind: 'pretend',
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

    settings: async (ref) => JSON.parse(fs.readFileSync(path.join(placeOf(ref), 'settings.json'), 'utf8')) as MachineSettings,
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
