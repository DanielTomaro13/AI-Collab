import type { MachineEnded } from '../src/server/machines/ended.js';
import { Holder } from '../src/server/machines/holder.js';
import { MachineTurn, type TurnDeps } from '../src/server/machines/turn.js';
import type { MachineStep } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { ground, later, setupOf } from './machines-holding.js';

/** One answer in a pretend workspace that is awake. `call` does what a tool call of its program does. */
export async function working({ agent = 'claude', ...o }: Partial<TurnDeps> & { agent?: ProviderId } = {}) {
  const g = ground();
  const threadId = g.thread('Price list');
  const of = { threadId, runId: 'r', messageId: 'm', agent };
  const holder = new Holder({ ...g, setup: () => setupOf(g), freeBytes: () => g.freeBytes(), changed: () => {}, wentOff: () => {} });
  later(() => holder.end());
  const hold = await holder.take(of, new AbortController().signal);
  const woken = await hold.wake();
  const told: MachineStep[] = [];
  const stopped: string[] = [];
  const turn = new MachineTurn(
    { store: g.store, now: () => g.clock.now(), stepChanged: (_id, step) => told.push(step), stop: (_id, { why }: MachineEnded) => stopped.push(why), ...o },
    of, hold, woken,
  );
  const waits = { begun: 0, ended: 0, sent: 0 };
  const call = (args: unknown, { signal = new AbortController().signal, tool = 'workspace_run' } = {}) =>
    turn.call(tool, args, { signal, ownerWaits: () => ((waits.begun += 1), () => void (waits.ended += 1)), wentOut: () => void (waits.sent += 1) });
  const steps = () => g.store.stepsOf('m');
  return { ...g, turn, call, steps, told, stopped, waits, woken, holder, hold };
}
