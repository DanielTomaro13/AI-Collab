import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ACCESS_LIMITS, effectiveAccess, type AccessOverview } from '../src/shared/access.js';
import { PROVIDER_IDS, type ProviderId, type ThreadRecord } from '../src/shared/types.js';
import { projectPathProblem, resolveNewProjectPath, resolveTurnAccess, snapshotRunAccess } from '../src/server/access.js';
import { canonicalizePath } from '../src/server/sandbox/seatbelt.js';
import { startServer, type RunningServer } from '../src/server/index.js';

let root = '';
let home = '';
let server: RunningServer;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-access-')));
  home = path.join(root, 'home');
  for (const dir of ['home/code/shop', 'home/.ssh', 'home/Library/Mail']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(root, 'app/data'),
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
  });
});

afterEach(async () => {
  await server.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

async function call<T>(route: string, method = 'GET', body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.baseUrl}${route}`, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

describe('access rules', () => {
  it('needs the limit, the conversation and the transport to agree', () => {
    const yes = { web: true, files: true, changes: false };
    const no = { web: false, files: false, changes: false };
    const on = { web: true, hasProject: true };
    expect(effectiveAccess(yes, on, yes)).toEqual(yes);
    expect(effectiveAccess(no, on, yes)).toEqual(no);
    expect(effectiveAccess(yes, { web: false, hasProject: false }, yes)).toEqual(no);
    expect(effectiveAccess(yes, on, no)).toEqual(no);
  });

  it('gives a new conversation nothing, whatever the limits say', () => {
    const thread = server.repo.createThread();
    const snapshot = snapshotRunAccess({ ...server, thread, agents: PROVIDER_IDS });
    for (const agent of PROVIDER_IDS) {
      expect(snapshot.agents[agent]).toEqual({ web: false, files: false, changes: false });
      expect(resolveTurnAccess({ ...server, snapshot, agent })).toBeUndefined();
    }
  });

  it('gives a workspace instead of a folder and connections, and takes it away in the middle of a run', () => {
    const { repo, adapters, config } = server;
    const project = repo.createProject({ name: 'shop', path: path.join(home, 'code/shop') });
    const thread = { ...repo.createThread({ workspaceId: project.id, webAccess: true }), connections: ['c1'] };
    repo.setAccessLimit('claude', { web: true, files: true, changes: false });
    const machine = { knowsYou: false, agents: ['claude' as const] };
    const snapshot = snapshotRunAccess({ repo, adapters, config, thread, agents: ['claude', 'grok'], machine });
    expect(snapshot).toMatchObject({ projectId: null, projectName: null, machine: { knowsYou: false }, agents: { claude: { files: false, machine: true } } });
    expect(snapshot.agents.grok).not.toHaveProperty('machine');
    const turn = (agent: 'claude' | 'grok', machineAgents?: ProviderId[]) => resolveTurnAccess({ ...server, snapshot, agent, machineAgents });
    expect(turn('claude', ['claude', 'grok'])).toEqual({ web: true, projectDir: null, changes: false, machine: true });
    // It was not there for Grok when the run began.
    expect(turn('grok', ['claude', 'grok'])?.machine).toBeUndefined();
    for (const now of [[], undefined, ['grok' as const]]) expect(turn('claude', now)).toEqual({ web: true, projectDir: null, changes: false });

    const ceiling = { claude: { web: true, files: true, changes: false } };
    expect(snapshotRunAccess({ repo, adapters, config, thread, agents: ['claude'], machine, ceiling }).agents.claude).not.toHaveProperty('machine');
    vi.spyOn(adapters, 'getCapabilities').mockReturnValue({ ...adapters.getCapabilities('claude'), machine: 'too_old' });
    expect(turn('claude', ['claude'])?.machine).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('refuses folders that hold logins, app data or the whole home folder', () => {
    const { config } = server;
    const problem = (p: string) => projectPathProblem(p, config, home);
    expect(problem(path.join(home, 'code/shop'))).toBeNull();
    for (const bad of [
      '/',
      root,
      home,
      path.join(home, '.ssh'),
      path.join(home, 'Library/Mail'),
      config.dataDir,
      path.dirname(config.dataDir),
      path.join(home, 'missing'),
    ]) {
      expect(problem(bad), bad).toEqual(expect.any(String));
    }
    const machinesDir = path.join(home, 'code/shop');
    expect(projectPathProblem(machinesDir, { ...config, paths: { ...config.paths, machinesDir } }, home)).toEqual(expect.any(String));
  });

  it('compares folders by the name they have on the disk', () => {
    // A Mac opens `library` as `Library`; the native function returns the real spelling.
    const real = fs.realpathSync.native;
    const spy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: string) =>
      real(p).replace(/\/library(?=\/|$)/, '/Library')) as typeof real);
    try {
      fs.mkdirSync(path.join(home, 'library/Mail'), { recursive: true });
      const typed = path.join(home, 'library/Mail');
      expect(() => resolveNewProjectPath(typed, server.config, home)).toThrow(/Hidden folders and Library/);
      expect(canonicalizePath(typed)).toBe(path.join(home, 'Library/Mail'));
      expect(canonicalizePath(path.join(typed, 'new'))).toBe(path.join(home, 'Library/Mail/new'));
    } finally {
      spy.mockRestore();
    }
  });

  it('follows links when a folder is added and rejects one that becomes a link later', () => {
    const { config } = server;
    const link = path.join(home, 'code/keys');
    fs.symlinkSync(path.join(home, '.ssh'), link);
    expect(() => resolveNewProjectPath(link, config, home)).toThrow(/Hidden folders/);

    const shop = path.join(home, 'code/shop');
    expect(resolveNewProjectPath(shop, config, home)).toBe(shop);
    fs.rmdirSync(shop);
    fs.symlinkSync(path.join(home, '.ssh'), shop);
    expect(projectPathProblem(shop, config, home)).toMatch(/link/);
  });

  it('rejects a folder when one above it becomes a link later', () => {
    const { config } = server;
    const shop = path.join(home, 'code/shop');
    fs.mkdirSync(path.join(home, 'private/shop'), { recursive: true });
    expect(projectPathProblem(shop, config, home)).toBeNull();
    fs.renameSync(path.join(home, 'code'), path.join(home, 'before'));
    fs.symlinkSync(path.join(home, 'private'), path.join(home, 'code'));
    expect(fs.lstatSync(shop).isDirectory()).toBe(true);
    expect(projectPathProblem(shop, config, home)).toMatch(/link/);
  });

  it('takes access away mid-run when a limit is lowered or the folder is removed, and never adds any', () => {
    const { repo } = server;
    const project = repo.createProject({ name: 'shop', path: path.join(home, 'code/shop') });
    const thread = repo.createThread({ webAccess: true, workspaceId: project.id });
    const snapshot = snapshotRunAccess({ ...server, thread, agents: ['claude', 'antigravity'] });
    const turn = (agent: 'claude' | 'antigravity') => resolveTurnAccess({ ...server, snapshot, agent });

    expect(turn('claude')).toEqual({ web: true, projectDir: project.path, changes: false });
    expect(turn('antigravity')).toBeUndefined();

    repo.setAccessLimit('antigravity', { web: true, files: true, changes: false });
    expect(turn('antigravity')).toBeUndefined();

    repo.setAccessLimit('claude', { web: false, files: true, changes: false });
    expect(turn('claude')).toEqual({ web: false, projectDir: project.path, changes: false });
    repo.deleteProject(project.id);
    expect(turn('claude')).toBeUndefined();
    expect(repo.getThread(thread.id)!.workspaceId).toBeNull();
  });
});

describe('access API', () => {
  it('lists limits and folder names without paths, and changes one switch at a time', async () => {
    server.repo.createProject({ name: 'shop', path: path.join(home, 'code/shop') });
    const before = await call<AccessOverview>('/api/access');
    expect(before.body.projects).toEqual([{ id: expect.any(String), name: 'shop', available: true, changes: false }]);
    expect(JSON.stringify(before.body)).not.toContain(root);
    expect(before.body.agents.map((a) => [a.provider, a.limit])).toEqual(
      PROVIDER_IDS.map((id) => [id, DEFAULT_ACCESS_LIMITS[id]]),
    );

    const after = await call<AccessOverview>('/api/access/grok', 'PUT', { web: false });
    expect(after.body.agents.find((a) => a.provider === 'grok')!.limit).toEqual({ web: false, files: true, changes: false });
    expect((await call('/api/access/grok', 'PUT', {})).status).toBe(400);
    expect((await call('/api/access/nobody', 'PUT', { web: true })).status).toBe(400);
  });

  it('keeps the conversation choices and accepts only registered folders', async () => {
    const project = server.repo.createProject({ name: 'shop', path: path.join(home, 'code/shop') });
    const created = await call<{ thread: ThreadRecord }>('/api/threads', 'POST', { title: 'Access' });
    expect(created.body.thread).toMatchObject({ webAccess: false, workspaceId: null, planCheck: 'deep' });

    const route = `/api/threads/${created.body.thread.id}`;
    const patched = await call<{ thread: ThreadRecord }>(route, 'PATCH', {
      webAccess: true,
      workspaceId: project.id,
      planCheck: 'always',
    });
    expect(patched.body.thread).toMatchObject({ webAccess: true, workspaceId: project.id, planCheck: 'always' });
    expect(server.repo.getThread(created.body.thread.id)).toMatchObject(patched.body.thread);

    expect((await call(route, 'PATCH', { workspaceId: path.join(home, '.ssh') })).status).toBe(400);
    expect((await call('/api/threads', 'POST', { workspaceId: 'nope' })).status).toBe(400);
  });
});
