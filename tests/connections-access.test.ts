import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessInRun, resolveTurnAccess, snapshotRunAccess } from '../src/server/access.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { Repository } from '../src/server/db/repo.js';
import { choiceOf, NO_ACCESS, underCeiling, type RunCeiling } from '../src/shared/access.js';
import { PROVIDER_IDS, type ProviderCapabilities, type ProviderId, type ThreadRecord } from '../src/shared/types.js';
import { connect, openWorld, type ConnectionsWorld } from './connections-harness.js';

let w: ConnectionsWorld;
let repo: Repository;
let notes: ConnectionRecord;
let mail: ConnectionRecord;
let thread: ThreadRecord;
let old: ProviderId | undefined;

const adapters = {
  getCapabilities: (agent: ProviderId) =>
    ({ access: { web: true, files: true, changes: true }, connections: agent === old ? 'too_old' : 'yes' }) as ProviderCapabilities,
};
const config = {} as Parameters<typeof snapshotRunAccess>[0]['config'];

beforeEach(() => {
  w = openWorld();
  repo = new Repository(w.db);
  old = undefined;
  notes = connect(w.db);
  mail = connect(w.db, { name: 'Mail', agents: ['claude', 'grok'] });
  const { id } = repo.createThread();
  w.widen.switchOn(id, notes.id);
  w.widen.switchOn(id, mail.id);
  thread = repo.getThread(id)!;
});
afterEach(() => w.close());

const snapshotOf = (agents: readonly ProviderId[] = PROVIDER_IDS, ceiling?: RunCeiling) =>
  snapshotRunAccess({ repo, adapters, config, thread, agents, ceiling });
const both = () => [notes.id, mail.id].sort();

describe('the connections of a run', () => {
  it('are those of the conversation that the owner opened to each agent', () => {
    old = 'grok';
    const { agents, connections } = snapshotOf();
    expect(agents.claude).toEqual({ web: false, files: false, changes: false, connections: both() });
    expect(agents.codex!.connections).toEqual([notes.id]);
    expect(agents.grok).not.toHaveProperty('connections');
    expect(connections).toEqual([{ id: mail.id, name: 'Mail' }, { id: notes.id, name: 'Notes' }]);
  });

  it('leave no trace when nothing is on', () => {
    const plain = snapshotRunAccess({ repo, adapters, config, thread: repo.createThread(), agents: ['claude'] });
    expect(plain).toEqual({ web: false, projectId: null, projectName: null, changes: false, agents: { claude: NO_ACCESS } });
    expect(resolveTurnAccess({ repo, adapters, config, snapshot: plain, agent: 'claude' })).toBeUndefined();
  });

  it('go when they are taken away, and never come after the start', () => {
    const snapshot = snapshotOf(['claude', 'codex']);
    const turn = (agent: ProviderId) => resolveTurnAccess({ repo, adapters, config, snapshot, agent })?.connections;
    expect(turn('claude')).toEqual(both());
    expect(turn('codex')).toEqual([notes.id]);

    w.widen.switchOn(thread.id, connect(w.db, { name: 'Later' }).id);
    w.widen.setAgents(mail.id, [...PROVIDER_IDS], w.store.get(mail.id)!.updatedAt);
    expect(turn('codex')).toEqual([notes.id]);
    expect(turn('claude')).toEqual(both());

    w.store.lower(notes.id, { withoutAgents: ['claude'] });
    w.store.setProblem(mail.id, 'sign_in');
    expect(turn('claude')).toBeUndefined();
    expect(turn('codex')).toEqual([notes.id]);
  });

  it('are those of the run for an agent that comes later', () => {
    const snapshot = snapshotOf(['codex']);
    const own = { repo, adapters, config, snapshot, agent: 'grok' as const };
    expect(resolveTurnAccess(own)).toEqual({ web: false, projectDir: null, changes: false, connections: both() });
    expect(accessInRun(own).connections).toEqual(both());
    expect(resolveTurnAccess({ ...own, agent: 'antigravity' })!.connections).toEqual([notes.id]);
  });

  it('are never more than a scheduled task was given', () => {
    const ceiling: RunCeiling = { claude: { ...NO_ACCESS, connections: [mail.id, 'one that is gone'], tools: [`${mail.id}:search#1`] } };
    const snapshot = snapshotOf(['claude', 'grok'], ceiling);
    expect(snapshot.agents).toEqual({ claude: { ...NO_ACCESS, connections: [mail.id] }, grok: NO_ACCESS });
    expect(snapshot.connections).toEqual([{ id: mail.id, name: 'Mail' }]);
    const turn = (agent: ProviderId) => resolveTurnAccess({ repo, adapters, config, snapshot, agent });
    expect(turn('claude')!.connections).toEqual([mail.id]);
    expect(turn('grok')).toBeUndefined();
    expect(turn('codex')).toBeUndefined();
    expect(underCeiling({ ...NO_ACCESS, connections: [notes.id] }, NO_ACCESS)).toEqual(NO_ACCESS);
  });

  it('are asked for again when the question is repeated', () => {
    expect(choiceOf(snapshotOf())).toEqual({ web: false, projectId: null, changes: false, connections: [mail.id, notes.id] });
    w.store.lower(mail.id, { isOn: false });
    w.store.lower(notes.id, { isOn: false });
    expect(choiceOf(snapshotOf())).toEqual({ web: false, projectId: null, changes: false });
  });
});
