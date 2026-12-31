import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { effectiveAccess, type RunAccessSnapshot } from '../src/shared/access.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import {
  PROVIDER_IDS,
  type AdapterEvent,
  type AdapterTurnRequest,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderId,
} from '../src/shared/types.js';
import { projectPathProblem, resolveTurnAccess, snapshotRunAccess } from '../src/server/access.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { NO_CHANGES } from '../src/server/changes/none.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { mixesWebAndFiles } from '../src/server/orchestrator/turn-sources.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');
let dir = '';

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-changes-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A database as version 007 left it, with a folder, a limit and a conversation that uses both. */
function createVersion7(dbPath: string): void {
  const older = path.join(dir, 'older');
  fs.mkdirSync(older);
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '008')) {
    fs.copyFileSync(path.join(MIGRATIONS, file), path.join(older, file));
  }
  const client = new DbClient(dbPath, { migrationsDir: older });
  client.exec(`
    INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'shop', '/srv/shop', 1);
    INSERT INTO provider_access (provider, web, files, updated_at) VALUES ('grok', 0, 1, 1);
    INSERT INTO threads (id, title, workspace_id, web_access, created_at, updated_at) VALUES ('t', 'Shop', 'p', 1, 1, 1);
    INSERT INTO runs (id, thread_id, mode, quality, selected_agents, status, started_at, config_snapshot)
      VALUES ('r', 't', 'parallel', 'fast', '["claude"]', 'completed', 1,
        '{"access":{"web":true,"projectId":"p","projectName":"shop","agents":{"claude":{"web":true,"files":true}}}}');
    INSERT INTO messages (id, thread_id, run_id, role, kind, agent_id, content, created_at, updated_at)
      VALUES ('m', 't', 'r', 'assistant', 'reply', 'claude', 'text', 1, 1);
  `);
  client.close();
}

function addSet(client: DbClient, id: string, status: string, threadId: string | null = 't'): void {
  client.run(
    'INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)',
    id, threadId, 'r', '/srv/shop', 'shop', status,
  );
  client.run("INSERT INTO changed_files (set_id, path, kind, after_text, digest) VALUES (?, 'a.js', 'new', 'x', 'd')", id);
}

describe('storage for suggested changes', () => {
  let client: DbClient;
  let repo: Repository;
  beforeEach(() => {
    const dbPath = path.join(dir, 'app.db');
    createVersion7(dbPath);
    client = new DbClient(dbPath);
    repo = new Repository(client);
  });
  afterEach(() => client.close());

  it('keeps an older database as it is, with everything new switched off', () => {
    expect(client.upgradeCopyPath).toMatch(/before-upgrade-008-/);
    expect(repo.getProject('p')).toEqual({ id: 'p', name: 'shop', path: '/srv/shop', changes: false, createdAt: 1 });
    expect(repo.getAccessLimit('grok')).toEqual({ web: false, files: true, changes: false });
    expect(repo.getThread('t')).toMatchObject({ workspaceId: 'p', webAccess: true, changeFiles: false });
    expect(repo.listThreadSummaries()).toMatchObject([{ id: 't', changedFiles: 0, messageCount: 1 }]);
    expect(client.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('gives no limit, folder or conversation the right to suggest changes until somebody does', () => {
    for (const agent of PROVIDER_IDS) expect(repo.getAccessLimit(agent).changes, agent).toBe(false);
    const thread = repo.createThread();
    expect(thread.changeFiles).toBe(false);
    expect(repo.updateThread(thread.id, { changeFiles: true })!.changeFiles).toBe(true);
    expect(repo.getThread(thread.id)!.changeFiles).toBe(true);
    repo.setProjectChanges('p', true);
    expect(repo.listProjects()[0]!.changes).toBe(true);
    repo.setAccessLimit('claude', { ...repo.getAccessLimit('claude'), changes: true });
    expect(repo.getAccessLimit('claude')).toEqual({ web: true, files: true, changes: true });
  });

  it('allows one waiting set per conversation, also while another one is written', () => {
    addSet(client, 'writing', 'applying');
    addSet(client, 'rest', 'open');
    expect(() => addSet(client, 'second', 'open')).toThrow(/UNIQUE/);
    client.run("UPDATE changed_files SET left_out = 1 WHERE set_id = 'writing'");
    expect(repo.listThreadSummaries({ onlyActiveOrUnread: true })).toMatchObject([{ id: 't', changedFiles: 1 }]);
  });

  it('keeps what was written to the folder when the conversation is deleted, and nothing else', () => {
    for (const status of ['open', 'applying', 'applied', 'undoing', 'undone']) addSet(client, status, status);
    expect(repo.deleteThread('t')).toBe(true);
    expect(client.all('SELECT id, thread_id FROM change_sets ORDER BY number')).toEqual([
      { id: 'applying', thread_id: null },
      { id: 'applied', thread_id: null },
      { id: 'undoing', thread_id: null },
    ]);
    expect(client.all('SELECT set_id FROM changed_files')).toHaveLength(3);
    client.run("DELETE FROM change_sets WHERE id = 'undoing'");
    addSet(client, 'later', 'applied', null);
    expect(client.get("SELECT number FROM change_sets WHERE id = 'later'")).toEqual({ number: 6 });
  });
});

describe('a write that has to be on the disk', () => {
  it('uses the strongest setting for its own transaction only', () => {
    const client = new DbClient(path.join(dir, 'app.db'));
    const setting = () => ({
      ...client.get<{ synchronous: number }>('PRAGMA synchronous'),
      ...client.get<{ fullfsync: number }>('PRAGMA fullfsync'),
    });
    const usual = setting();
    const count = () => client.get("SELECT COUNT(*) AS n FROM threads")!.n;
    const add = (id: string) => client.run("INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, 'T', 1, 1)", id);

    expect(client.durably(() => (add('a'), setting()))).toEqual({ synchronous: 2, fullfsync: 1 });
    expect(setting()).toEqual(usual);
    expect(() => client.durably(() => { add('b'); throw new Error('no'); })).toThrow('no');
    expect(setting()).toEqual(usual);
    expect(count()).toBe(1);
    expect(() => client.transaction(() => client.durably(() => add('c')))).toThrow(/durable/);
    client.close();
  });
});

describe('who may suggest changes', () => {
  const all = { web: true, files: true, changes: true };
  const on = { web: false, hasProject: true, changes: true };

  it('needs the limit, the conversation, the folder and the adapter to agree', () => {
    expect(effectiveAccess(all, on, all)).toEqual({ web: false, files: true, changes: true });
    for (const access of [
      effectiveAccess({ ...all, changes: false }, on, all),
      effectiveAccess({ ...all, files: false }, on, all),
      effectiveAccess(all, { ...on, changes: false }, all),
      effectiveAccess(all, { ...on, hasProject: false }, all),
      effectiveAccess(all, { web: false, hasProject: true }, all),
      effectiveAccess(all, on, { ...all, changes: false }),
    ]) {
      expect(access.changes).toBe(false);
    }
  });

  it('sends texts to an agent that cannot open files, only where changes are on', () => {
    const noFiles = { ...all, files: false };
    expect(effectiveAccess(all, on, noFiles)).toEqual({ web: false, files: false, changes: true, text: true });
    // It may read as a reviewer even when it may not change anything itself.
    expect(effectiveAccess({ ...all, changes: false }, on, noFiles)).toMatchObject({ changes: false, text: true });
    expect(effectiveAccess({ ...all, files: false }, on, noFiles)).toEqual({ web: false, files: false, changes: false });
    expect(effectiveAccess(all, { ...on, changes: false }, noFiles)).toEqual({ web: false, files: false, changes: false });
  });

  describe('in a run', () => {
    let repo: Repository;
    let shop = '';
    let supported: Partial<Record<ProviderId, ProviderCapabilities['access']>>;
    const config = () => ({ dataDir: path.join(dir, 'data'), sandboxDir: path.join(dir, 'state/sandbox'), paths: { machinesDir: path.join(dir, 'vm') } });
    const adapters = {
      getCapabilities: (id: ProviderId) =>
        ({ supportsImages: false, supportsJsonSchema: false, access: supported[id], models: { fast: '', deep: '' } }),
    };

    beforeEach(() => {
      shop = path.join(dir, 'code/shop');
      fs.mkdirSync(shop, { recursive: true });
      repo = new Repository(new DbClient(':memory:'));
      supported = { claude: all, codex: { web: true, files: false, changes: true } };
    });
    afterEach(() => repo.db.close());

    function start(web = false) {
      const project = repo.createProject({ name: 'shop', path: shop });
      repo.setProjectChanges(project.id, true);
      repo.setAccessLimit('claude', all);
      repo.setAccessLimit('codex', all);
      const thread = repo.createThread({ workspaceId: project.id, webAccess: web, changeFiles: true });
      const snapshot = snapshotRunAccess({ repo, adapters, config: config(), thread, agents: ['claude', 'codex'] });
      const turn = (agent: ProviderId, copyDir: string | null = '/copies/r', from: RunAccessSnapshot = snapshot) =>
        resolveTurnAccess({ repo, adapters, config: config(), snapshot: from, agent, copyDir });
      return { project, snapshot, turn };
    }

    it('reads the copy instead of the folder, and changes nothing without a copy', () => {
      const { turn } = start();
      expect(turn('claude')).toEqual({ web: false, projectDir: '/copies/r', changes: true });
      expect(turn('codex')).toEqual({ web: false, projectDir: null, changes: true, text: true });
      expect(turn('claude', null)).toEqual({ web: false, projectDir: shop, changes: false });
      expect(turn('codex', null)).toBeUndefined();
    });

    it('stops at once when a limit is lowered, the folder is closed or removed', () => {
      const { turn, project } = start();
      repo.setAccessLimit('claude', { ...all, changes: false });
      expect(turn('claude')).toEqual({ web: false, projectDir: '/copies/r', changes: false });
      repo.setAccessLimit('codex', { ...all, files: false });
      expect(turn('codex')).toBeUndefined();
      repo.setAccessLimit('claude', all);
      repo.setProjectChanges(project.id, false);
      expect(turn('claude')).toMatchObject({ projectDir: '/copies/r', changes: false });
      repo.deleteProject(project.id);
      expect(turn('claude')).toBeUndefined();
    });

    it('takes a run from before this existed, and an agent added later, as a no', () => {
      const { turn, snapshot } = start();
      const old = { ...snapshot, agents: { claude: { web: false, files: true } } } as unknown as RunAccessSnapshot;
      delete old.changes;
      expect(turn('claude', '/copies/r', old)).toMatchObject({ projectDir: '/copies/r', changes: false });
      expect(turn('claude', '/copies/r', { ...old, changes: true })).toMatchObject({ changes: false });
      expect(turn('codex', '/copies/r', { ...old, changes: true })).toBeUndefined();
    });

    it('counts texts that are sent as files when the web is on too', () => {
      const { snapshot } = start(true);
      const { claude: _claude, ...agents } = snapshot.agents;
      expect(agents).toEqual({ codex: { web: true, files: false, changes: true, text: true } });
      expect(mixesWebAndFiles({ ...snapshot, agents })).toBe(true);
    });

    it('is offered by every agent, because all their programs were checked on a Mac', () => {
      const registry = new AdapterRegistry({
        config: loadConfig({ AI_COLLAB_DEFAULT_TRANSPORT: 'cli' }, { envFilePath: null, baseEnv: {} }),
        circuitStore: repo,
      });
      const mock = new MockProviderAdapter({ id: 'claude' });
      for (const id of PROVIDER_IDS) expect(registry.getCapabilities(id).access!.changes, id).toBe(true);
      expect(mock.capabilities.access!.changes).toBe(true);
    });

    it('keeps the copies out of the sandbox folder and off the list of project folders', () => {
      const copies = copiesDirFor(config().sandboxDir);
      expect(copies).toBe(path.join(dir, 'state/copies-sandbox'));
      expect(copiesDirFor(`${config().sandboxDir}/`)).toBe(copies);
      fs.mkdirSync(path.join(copies, 'p/r'), { recursive: true });
      expect(projectPathProblem(path.join(copies, 'p/r'), config())).toMatch(/own data/);
      expect(projectPathProblem(copies, config())).toMatch(/own data/);
      const machines = config().paths.machinesDir;
      fs.mkdirSync(path.join(machines, 'm'), { recursive: true });
      expect(projectPathProblem(machines, config())).toMatch(/own data/);
      expect(projectPathProblem(path.join(machines, 'm'), config())).toMatch(/own data/);
    });
  });
});

describe('the service while nothing implements it', () => {
  it('gives a run no copy and leaves an answer as it is', async () => {
    const project = { id: 'p', name: 'shop', path: '/srv/shop', changes: true, createdAt: 1 };
    const run = await NO_CHANGES.openRun({ threadId: 't', runId: 'r', project, signal: new AbortController().signal });
    const turn = run.startTurn({ messageId: 'm', agent: 'claude', changes: true, asText: false, may: () => true });
    expect(run.dir).toBeNull();
    expect(turn.show('text')).toBe('text');
    expect(turn.take('text')).toEqual({ shown: 'text', followUp: null });
    expect(await turn.commit()).toEqual({ changed: [], failed: [], activity: [], problem: null });
    expect(NO_CHANGES.list('t')).toEqual([]);
    await expect(NO_CHANGES.apply('x', [])).rejects.toMatchObject({ code: ERROR_CODES.NOT_FOUND });
  });
});

/** Answers with an error, like a CLI whose plan is used up or that is signed out. */
class Cli implements ProviderAdapter {
  readonly id = 'codex' as const;
  readonly seen: AdapterTurnRequest[] = [];
  readonly capabilities: ProviderCapabilities;
  error: string | null = null;

  constructor(readonly transport: 'cli-oneshot' | 'api' = 'cli-oneshot') {
    this.capabilities = { supportsImages: false, supportsJsonSchema: false, models: { fast: '', deep: '' } };
  }

  async healthCheck(): Promise<never> {
    throw new Error('not used');
  }

  async *streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    this.seen.push(req);
    if (this.error) yield { type: 'error', code: this.error, message: 'no', retryable: false };
    else yield { type: 'done', fullText: 'ok', thinking: '', durationMs: 1 };
  }
}

describe('texts from the project folder', () => {
  const request = (more: Partial<AdapterTurnRequest> = {}): AdapterTurnRequest => ({
    runId: 'r',
    threadId: 't',
    provider: 'codex',
    systemPrompt: 'SYSTEM',
    prompt: 'QUESTION',
    projectText: 'FILE TEXT',
    changeRules: 'BLOCK RULES',
    quality: 'fast',
    signal: new AbortController().signal,
    ...more,
  });

  function setUp(cli = new Cli()) {
    const api = new MockProviderAdapter({ id: 'codex', delayMs: 0, customResponse: 'from the API', supportsImages: true });
    const atApi: AdapterTurnRequest[] = [];
    const stream = api.streamTurn.bind(api);
    api.streamTurn = (req) => {
      atApi.push(req);
      return stream(req);
    };
    const circuits = new Map<string, unknown>();
    const registry = new AdapterRegistry({
      config: loadConfig({ AI_COLLAB_DEFAULT_TRANSPORT: 'cli', AUTO_API_FALLBACK: 'true' }, { envFilePath: null, baseEnv: {} }),
      circuitStore: {
        getCircuitState: (id: string) => circuits.get(id),
        upsertCircuitState: (record: { provider: string }) => {
          circuits.set(record.provider, { updatedAt: Date.now(), ...record });
          return circuits.get(record.provider);
        },
      } as never,
      primaryOverrides: { codex: cli },
      apiFallbackOverrides: { codex: api },
    });
    const turn = async (req: AdapterTurnRequest, opts: { forceApiFallback?: boolean; userInitiated?: boolean } = {}) => {
      const events: AdapterEvent[] = [];
      for await (const ev of registry.streamTurn({ request: req, ...opts })) events.push(ev);
      return events;
    };
    return { cli, atApi, turn };
  }

  function expectNothingFromTheFolder(seen: AdapterTurnRequest | undefined): void {
    expect(seen).toBeDefined();
    const { signal: _signal, ...sent } = seen!;
    expect(JSON.stringify(sent)).not.toMatch(/FILE TEXT|BLOCK RULES/);
    expect(seen).toMatchObject({ prompt: 'QUESTION' });
    expect(seen!.systemPrompt).toMatch(/^SYSTEM\n\nCorrection: web search and project files are not available/);
    expect(seen!.access).toBeUndefined();
  }

  it('reach the CLI of the plan in front of the prompts', async () => {
    const { cli, atApi, turn } = setUp();
    await turn(request());
    expect(cli.seen[0]).toMatchObject({ systemPrompt: 'BLOCK RULES\n\nSYSTEM', prompt: 'FILE TEXT\n\nQUESTION' });
    expect(cli.seen[0]).not.toHaveProperty('projectText');
    expect(cli.seen[0]).not.toHaveProperty('changeRules');
    const plain = request({ projectText: undefined, changeRules: undefined });
    await turn(plain);
    expect(cli.seen[1]).toBe(plain);
    expect(atApi).toHaveLength(0);
  });

  it.each([
    ['with access', { web: false, projectDir: null, changes: true, text: true }],
    ['without access', undefined],
  ])('stay out of the paid API when the plan is used up, in that turn and in the next (%s)', async (_name, access) => {
    const { cli, atApi, turn } = setUp();
    cli.error = ERROR_CODES.CLI_SUBSCRIPTION_CAP;
    await turn(request({ access }));
    expectNothingFromTheFolder(atApi[0]);
    await turn(request({ access }));
    expect(cli.seen).toHaveLength(1);
    expectNothingFromTheFolder(atApi[1]);
  });

  it('stay out of the paid API when a login check fails', async () => {
    const { cli, atApi, turn } = setUp();
    cli.error = ERROR_CODES.CLI_AUTH_EXPIRED;
    await turn(request());
    expect(atApi).toHaveLength(0);
    await turn(request(), { userInitiated: true });
    expect(cli.seen).toHaveLength(2);
    expectNothingFromTheFolder(atApi[0]);
  });

  it('stay out of the paid API when the owner chose it, when pictures need it, and when it is all there is', async () => {
    const { atApi, turn } = setUp();
    await turn(request(), { forceApiFallback: true });
    expectNothingFromTheFolder(atApi[0]);
    await turn(request({ transportOverride: 'api' }));
    expectNothingFromTheFolder(atApi[1]);
    const picture = {
      id: 'a', messageId: 'm', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1, storagePath: '/x', createdAt: 1,
    };
    await turn(request({ attachments: [picture] }));
    expectNothingFromTheFolder(atApi[2]);

    const onlyApi = setUp(new Cli('api'));
    await onlyApi.turn(request());
    expectNothingFromTheFolder(onlyApi.cli.seen[0]);
  });

  it('let a turn fail that may only run on the plan', async () => {
    const { cli, atApi, turn } = setUp();
    cli.error = ERROR_CODES.CLI_SUBSCRIPTION_CAP;
    const first = await turn(request({ planOnly: true }));
    expect(first.at(-1)).toMatchObject({ type: 'error', code: ERROR_CODES.CLI_SUBSCRIPTION_CAP });
    const second = await turn(request({ planOnly: true }));
    expect(second.at(-1)).toMatchObject({ type: 'error', code: ERROR_CODES.CLI_SUBSCRIPTION_CAP });
    expect(atApi).toHaveLength(0);
  });
});
