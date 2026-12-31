import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { SavedTeamStore } from '../src/server/db/saved-teams.js';
import {
  MAX_SAVED_TEAMS,
  TeamSettingsSchema,
  teamNameKey,
  type SavedTeam,
  type TeamSettings,
} from '../src/shared/saved-teams.js';
import type { ThreadRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-teams-test-'));
  tempDirs.push(dir);
  return dir;
}

function team(patch: Partial<TeamSettings> = {}): TeamSettings {
  return TeamSettingsSchema.parse({
    name: 'Newsletter',
    mode: 'collaborate',
    agents: ['codex', 'claude'],
    jobs: { codex: 'Writes the text', claude: 'Checks numbers and sources' },
    webAccess: true,
    ...patch,
  });
}

describe('what a team holds', () => {
  it('keeps only what its way of working uses', () => {
    const relay = team({
      mode: 'relay',
      lens: 'red-team',
      moderator: 'claude',
      steps: [
        { agentId: 'grok', role: 'Draft' },
        { agentId: 'claude', role: 'Check', job: 'Check every date' },
        { agentId: 'grok', role: 'Refine' },
      ],
    });
    expect(relay).toMatchObject({ agents: ['grok', 'claude'], jobs: {}, lens: 'balanced', moderator: 'auto' });
    expect(relay.steps).toHaveLength(3);

    const council = team({
      mode: 'council',
      moderator: 'claude',
      jobs: { codex: '  ', claude: ' Checks ', grok: 'Is not in this team' },
      steps: relay.steps,
    });
    expect(council).toMatchObject({ steps: [], moderator: 'claude', jobs: { claude: 'Checks' } });
    expect(Object.keys(council.jobs)).toEqual(['claude']);
    expect(team({ mode: 'council', moderator: 'grok' }).moderator).toBe('auto');
  });

  it('says in plain words what is missing', () => {
    const problem = (patch: Partial<TeamSettings>) =>
      TeamSettingsSchema.safeParse({ ...team(), ...patch }).error?.issues[0]?.message;
    expect(problem({ name: '   ' })).toBe('Give the team a name.');
    expect(problem({ agents: ['claude'] })).toMatch(/^Pick at least two agents/);
    expect(problem({ mode: 'parallel', agents: [] })).toBe('Pick at least one agent.');
    expect(problem({ mode: 'relay' })).toBe('Give the steps to at least two agents.');
    expect(problem({ mode: 'parallel', agents: ['claude'] })).toBeUndefined();
    expect(problem({ jobs: { claude: 'x'.repeat(201) } })).toBeDefined();
  });

  it('does not take over anything it does not know', () => {
    const parsed = TeamSettingsSchema.parse({ ...team(), fileChanges: true, access: { files: true } });
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(team()).sort());
  });

  it('compares names without capitals and extra spaces', () => {
    expect(teamNameKey('  Weekly   NEWS ')).toBe(teamNameKey('weekly news'));
    expect(teamNameKey('Weekly news 2')).not.toBe(teamNameKey('Weekly news'));
  });
});

describe('teams in the database', () => {
  it('are added to an existing database that keeps everything', () => {
    const dir = makeTempDir();
    const older = path.join(dir, 'older');
    fs.mkdirSync(older);
    for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '011')) {
      fs.copyFileSync(path.join(MIGRATIONS, file), path.join(older, file));
    }
    const dbPath = path.join(dir, 'app.db');
    const before = new DbClient(dbPath, { migrationsDir: older });
    before.db.exec(`
      INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'Shop', '/tmp/shop', 1);
      INSERT INTO threads (id, title, relay_config, web_access, workspace_id, created_at, updated_at)
        VALUES ('t', 'Old', '[{"agentId":"grok","role":"Draft"}]', 1, 'p', 1, 2);
      INSERT INTO runs (id, thread_id, mode, quality, selected_agents, status, config_snapshot, started_at)
        VALUES ('r', 't', 'relay', 'deep', '["grok"]', 'completed', '{"relayConfig":[]}', 1);
      INSERT INTO messages (id, thread_id, run_id, role, kind, agent_id, content, created_at, updated_at)
        VALUES ('m', 't', 'r', 'assistant', 'relay_step', 'grok', 'text', 2, 3);
    `);
    const old = Object.fromEntries(
      ['threads', 'runs', 'messages', 'projects'].map((table) => [table, before.get(`SELECT * FROM ${table}`)]),
    );
    before.close();

    const client = new DbClient(dbPath);
    expect(client.get('SELECT * FROM threads')).toEqual({ ...(old.threads as object), team_json: null, library_json: null, connections_json: null, machine_json: null });
    expect(client.get('SELECT * FROM messages')).toEqual({ ...(old.messages as object), typed: 0 });
    for (const table of ['runs', 'projects']) {
      expect(client.get(`SELECT * FROM ${table}`)).toEqual(old[table]);
    }
    const repo = new Repository(client);
    expect(repo.getThread('t')).toMatchObject({
      team: null,
      webAccess: true,
      workspaceId: 'p',
      relayConfig: [{ agentId: 'grok', role: 'Draft' }],
    });

    const teams = new SavedTeamStore(client);
    const saved = teams.save('team-0001', team({ workspaceId: 'p' }));
    teams.choose('t', saved);
    client.close();

    const again = new DbClient(dbPath);
    expect(new SavedTeamStore(again).list()).toMatchObject([{ id: 'team-0001', name: 'Newsletter' }]);
    expect(new Repository(again).getThread('t')?.team).toMatchObject({ id: 'team-0001', jobs: saved.jobs });
    again.close();
  });

  it('survive an entry that cannot be read', () => {
    const client = new DbClient(':memory:');
    const teams = new SavedTeamStore(client);
    teams.save('team-0001', team());
    client.run(`INSERT INTO saved_teams VALUES ('team-0002', 'x', '{"mode":"new"}', 1, 1, NULL)`);
    const repo = new Repository(client);
    const thread = repo.createThread({ title: 'T' });
    client.run(`UPDATE threads SET team_json = '{"id":' WHERE id = ?`, thread.id);

    expect(teams.list().map((t) => t.id)).toEqual(['team-0001']);
    expect(repo.getThread(thread.id)?.team).toBeNull();
    client.close();
  });
});

describe('teams on several devices', () => {
  let app: Awaited<ReturnType<typeof bootEngine>>;
  beforeAll(async () => {
    app = await bootEngine();
  });
  afterEach(() => app.server.repo.db.run('DELETE FROM saved_teams'));
  afterAll(closeAll);

  type Answer = { team: SavedTeam; error?: { message: string } };
  const list = async () => (await app.api<{ teams: SavedTeam[] }>('/api/teams')).body.teams;
  const put = (id: string, body: unknown) => app.api<Answer>(`/api/teams/${id}`, 'PUT', body);

  it('shows a change of one device on the other and never writes over it unseen', async () => {
    const { body: first } = await put('team-0001', { team: team() });
    const onPhone = await list();
    expect(onPhone).toEqual([first.team]);

    // The laptop changes the team first.
    const laptop = await put('team-0001', { team: team({ quality: 'deep' }), basedOn: first.team.updatedAt });
    expect(laptop.status).toBe(200);
    expect(laptop.body.team.updatedAt).toBeGreaterThan(first.team.updatedAt);
    expect(laptop.body.team.createdAt).toBe(first.team.createdAt);

    const phone = await put('team-0001', { team: team({ name: 'Mine' }), basedOn: onPhone[0]!.updatedAt });
    expect(phone.status).toBe(409);
    expect(phone.body.error?.message).toBe('This team was changed on another device in the meantime.');
    expect(await list()).toEqual([laptop.body.team]);

    const seen = await put('team-0001', { team: team({ name: 'Mine' }), basedOn: laptop.body.team.updatedAt });
    expect(seen.body.team.name).toBe('Mine');
  });

  it('takes a repeated request once', async () => {
    const { body } = await put('team-0001', { team: team() });
    const repeated = await put('team-0001', { team: team() });
    expect(repeated).toMatchObject({ status: 200, body: { team: body.team } });

    const changed = await put('team-0001', { team: team({ name: 'B' }), basedOn: body.team.updatedAt });
    const twice = await put('team-0001', { team: team({ name: 'B' }), basedOn: body.team.updatedAt });
    expect(twice.body.team).toEqual(changed.body.team);
    expect(await list()).toHaveLength(1);
  });

  it('says when the other device deleted the team, and can bring it back', async () => {
    const { body } = await put('team-0001', { team: team() });
    expect((await app.api('/api/teams/team-0001', 'DELETE')).status).toBe(200);
    expect((await app.api('/api/teams/team-0001', 'DELETE')).status).toBe(200);
    expect(await list()).toEqual([]);

    const late = await put('team-0001', { team: team({ name: 'B' }), basedOn: body.team.updatedAt });
    expect(late.status).toBe(404);
    expect(late.body.error?.message).toBe('This team was deleted on another device.');

    expect((await put('team-0001', { team: team() })).status).toBe(200);
    expect((await list()).map((t) => t.name)).toEqual(['Newsletter']);
  });

  it('refuses the same name twice, also in another spelling', async () => {
    await put('team-0001', { team: team({ name: 'Weekly news' }) });
    const other = await put('team-0002', { team: team({ name: ' weekly  NEWS' }) });
    expect(other.status).toBe(422);
    expect(other.body.error?.message).toBe('You already have a team called "Weekly news". Choose another name.');

    const free = await put('team-0002', { team: team({ name: 'Other' }) });
    const renamed = await put('team-0002', {
      team: team({ name: 'Weekly News' }),
      basedOn: free.body.team.updatedAt,
    });
    expect(renamed.status).toBe(422);
    // Its own name is free for a team, also with other capitals.
    const own = await put('team-0002', { team: team({ name: 'OTHER' }), basedOn: free.body.team.updatedAt });
    expect(own.body.team.name).toBe('OTHER');
  });

  it(`keeps ${MAX_SAVED_TEAMS} teams at most`, async () => {
    for (let n = 1; n <= MAX_SAVED_TEAMS; n++) {
      expect((await put(`team-00${n}`.padEnd(9, 'x'), { team: team({ name: `Team ${n}` }) })).status).toBe(200);
    }
    const more = await put('team-more', { team: team({ name: 'One more' }) });
    expect(more.status).toBe(422);
    expect(more.body.error?.message).toMatch(/^You can keep 30 teams\./);
    expect(await list()).toHaveLength(MAX_SAVED_TEAMS);

    // A full list can still be changed.
    const one = (await list())[0]!;
    const { id, createdAt: _c, updatedAt, lastUsedAt: _l, ...settings } = one;
    expect((await put(id, { team: { ...settings, name: 'Changed' }, basedOn: updatedAt })).status).toBe(200);
  });

  it('refuses what is not a team', async () => {
    const bad = await put('team-0001', { team: { ...team(), agents: ['claude', 'someone'] } });
    expect(bad).toMatchObject({ status: 400, body: { error: { message: expect.stringMatching(/^This team could not/) } } });
    const unnamed = await put('team-0001', { team: { ...team(), name: ' ' } });
    expect(unnamed.body.error?.message).toBe('Give the team a name.');
    expect((await put('x', { team: team() })).status).toBe(400);
    expect(await list()).toEqual([]);
  });

  it('puts the team that was used last first and keeps what was chosen in the conversation', async () => {
    await put('team-0001', { team: team({ name: 'A' }) });
    const { body } = await put('team-0002', { team: team({ name: 'B' }) });
    expect((await list()).map((t) => t.name)).toEqual(['B', 'A']);

    const a = (await list())[1]!;
    const created = await app.api<{ thread: ThreadRecord }>('/api/threads', 'POST', { title: 'T', team: a });
    const threadId = created.body.thread.id;
    expect(created.body.thread.team).toMatchObject({ id: 'team-0001', name: 'A' });
    expect((await list()).map((t) => t.name)).toEqual(['A', 'B']);

    await app.api(`/api/threads/${threadId}`, 'PATCH', { team: body.team, webAccess: true });
    expect((await list()).map((t) => t.name)).toEqual(['B', 'A']);

    // Neither a change nor a deletion reaches the conversation.
    await put('team-0002', { team: team({ name: 'C', jobs: {} }), basedOn: body.team.updatedAt });
    await app.api('/api/teams/team-0002', 'DELETE');
    const patched = await app.api<{ thread: ThreadRecord }>(`/api/threads/${threadId}`, 'PATCH', { title: 'New' });
    expect(patched.body.thread).toMatchObject({ title: 'New', webAccess: true });
    expect(patched.body.thread.team).toMatchObject({ name: 'B', jobs: { codex: 'Writes the text' } });

    const without = await app.api<{ thread: ThreadRecord }>(`/api/threads/${threadId}`, 'PATCH', { team: null });
    expect(without.body.thread.team).toBeNull();
  });

  it('tells a second open device which team was chosen', async () => {
    const { body } = await put('team-0001', { team: team() });
    const thread = app.thread();
    await app.api(`/api/threads/${thread.id}`, 'PATCH', { team: body.team });
    const [event] = app.server.repo.getEventsAfter(thread.id, 0).filter((e) => e.type === 'thread.updated');
    expect((event?.payload as { thread: ThreadRecord }).thread.team?.name).toBe('Newsletter');
  });

  it('does not keep a key that slipped into the name or the step of a saved team', async () => {
    const key = `sk-ant-${'a1B2'.repeat(8)}`;
    const steps = [
      { agentId: 'claude' as const, role: 'Write', job: `Use ${key}` },
      { agentId: 'grok' as const, role: 'Check' },
    ];
    for (const settings of [{ name: key }, { mode: 'relay' as const, jobs: {}, steps }]) {
      expect((await put('team-0001', { team: team(settings) })).status).toBe(422);
    }
    expect(await list()).toEqual([]);
  });

  it('does not keep a key that slipped into a job', async () => {
    const key = `sk-ant-api03-${'a1B2'.repeat(20)}`;
    const refused = await put('team-0001', { team: team({ jobs: { claude: `Use ${key}` } }) });
    expect(refused.status).toBe(422);
    const inStep = { agentId: 'claude', role: 'Check', job: `Use ${key}` };
    expect((await app.api('/api/threads', 'POST', { title: 'T', relayConfig: [inStep] })).status).toBe(422);
    expect(await list()).toEqual([]);

    const hiding = await bootEngine({ env: { SECRET_GUARD_MODE: 'redact' } });
    const job = `${'Check. '.repeat(14)}${key}`;
    const saved = await hiding.api<Answer>('/api/teams/team-0001', 'PUT', { team: team({ jobs: { claude: job } }) });
    expect(saved.body.team.jobs.claude).toMatch(/^Check\. .*\[REDACTED/);
    expect((await hiding.api<{ teams: SavedTeam[] }>('/api/teams')).body.teams).toHaveLength(1);
  });
});
