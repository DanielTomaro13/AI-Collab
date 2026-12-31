import { setTimeout as sleep } from 'node:timers/promises';
import { WALL_WAYS, type WallCheck, type WallLine } from '../src/shared/machines.js';
import type { AiHere } from '../src/server/machines/ais-here.js';
import type { MakeStep, PlaceCheck } from '../src/server/machines/places/types.js';
import type { VmPlace } from '../src/server/machines/places/vm.js';
import { vmFolder, type Prepared } from '../src/server/machines/vm-folder.js';

/** For the page on the Mac in a real browser: a place where nothing is loaded and nothing runs. It says what the test wants. */
export interface MadeUpPlace {
  place: VmPlace;
  check: PlaceCheck;
  prepared: Prepared | null;
  isAllowed: boolean;
  /** What stands in the way of a closed wall. */
  open: WallLine[];
  /** What it says next while it is made. `goOn` ends that. */
  say(step: MakeStep): void;
  goOn(): void;
  machines: Map<string, boolean>;
}

export const AIS_HERE: AiHere[] = [{ id: 'antigravity', can: 'yes' }, { id: 'claude', can: 'yes' }, { id: 'grok', can: 'yes' }];

export function madeUpWall(open: readonly WallLine[], before: WallCheck | null = null): WallCheck {
  const tried: Partial<Record<WallLine['to'], string>> = { this_mac: '192.0.2.10', home_network: '192.0.2.1', tailnet: '198.51.100.7' };
  const lines = WALL_WAYS.map((to): WallLine => {
    if (to === 'internet') return { to, found: 'open' };
    return to === 'metadata' || to === 'ipv6' ? { to, found: 'not_tried' } : { to, found: 'closed', ...(tried[to] ? { tried: tried[to] } : {}) };
  });
  return {
    at: Date.now(), checkedFor: 'home', yesTo: before?.yesTo ?? [],
    lines: [...lines.filter(({ to }) => !open.some((one) => one.to === to)), ...open],
  };
}

export function madeUpPlace(dir: string, { waits = false } = {}): MadeUpPlace {
  let say: ((step: MakeStep) => void) | undefined;
  let goOn = (): void => {};
  const asIs = (secondLock: Prepared['secondLock']): Prepared => ({ dir, version: '0.8.7', image: 'made-up', secondLock, at: Date.now() });
  const machines = new Map<string, boolean>();
  const known: MadeUpPlace = {
    check: { isPossible: true }, prepared: null, isAllowed: true, open: [], machines,
    say: (step) => say?.(step),
    goOn: () => goOn(),
    place: {
      kind: 'vm',
      folder: vmFolder(dir),
      check: async () => known.check,
      prepared: () => known.prepared,
      isReady: () => known.prepared !== null,
      assertMayLoad: async () => {},
      lookAtVersion: async () => ({ isAllowed: known.isAllowed, lookedAt: Date.now() }),
      async prepare(tell, signal) {
        say = tell;
        if (waits) {
          await new Promise<void>((resolve, reject) => {
            goOn = resolve;
            signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
          });
        }
        return (known.prepared = asIs('on'));
      },
      checkWall: async (before = null) => (await sleep(20), madeUpWall(known.open, before)),
      mayStart: async (wall) => ({ words: null, wall }),
      make: async ({ id }) => (machines.set(`vm-${id}`, false), `vm-${id}`),
      list: async () => [...machines].map(([ref, isOn]) => ({ ref, isOn })),
      off: async (ref) => void machines.set(ref, false),
      remove: async (ref) => void machines.delete(ref),
      removeAll: async () => {
        machines.clear();
        known.prepared = null;
      },
      bytes: async () => 1_200_000_000,
      sent: async () => null,
      settings: () => Promise.reject(new Error('Nobody asks this here.')),
      folders: () => ({ work: '/workspace', outputs: '/outputs' }),
      wake: async (ref) => void machines.set(ref, true),
      line: () => {
        throw new Error('Nothing runs here.');
      },
    },
  };
  return known;
}
