import { describe, expect, it } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import { MAX_TEAM_NAME_CHARS, TeamSettingsSchema, type ThreadTeam } from '../src/shared/saved-teams.js';
import type {
  CouncilConfig,
  ProviderHealth,
  ProviderId,
  RunRecord,
} from '../src/shared/types.js';
import { readChoices, withFolderChange } from '../src/web/lib/access.js';
import {
  copyName,
  describeAbsent,
  describeJob,
  describeTeam,
  describeWho,
  intentOf,
  isChanged,
  patchForTeam,
  readJob,
  sameChoice,
  shorten,
  teamFromSetup,
  teamIdeas,
  withStepText,
  type TeamSetup,
} from '../src/web/lib/saved-teams.js';

const COUNCIL: CouncilConfig = { maxRounds: 3, anonymizePeers: false, lens: 'balanced', moderator: 'auto' };

function team(patch: Partial<ThreadTeam> = {}): ThreadTeam {
  return {
    ...TeamSettingsSchema.parse({
      name: 'Newsletter',
      mode: 'collaborate',
      agents: ['codex', 'claude'],
      jobs: { codex: 'Writes the text', claude: 'Checks numbers and sources' },
      webAccess: true,
      ...patch,
    }),
    id: 'team-1',
  };
}

const folder = (available: boolean) =>
  ({ projects: [{ id: 'p1', name: 'Garden', available }] }) as unknown as AccessOverview;

/** What the conversation shows after the team was chosen in it. */
function setupAfter(chosen: ThreadTeam, access: AccessOverview | null = null): [ThreadTeam, TeamSetup] {
  const patch = patchForTeam(chosen, COUNCIL, access);
  return [
    patch.team,
    {
      intent: intentOf(patch.defaultMode, patch.defaultAgents),
      agents: patch.defaultAgents,
      quality: patch.defaultQuality,
      councilConfig: patch.councilConfig,
      relayConfig: patch.relayConfig,
      webAccess: patch.webAccess,
      workspaceId: patch.workspaceId,
    },
  ];
}

const RELAY = {
  mode: 'relay' as const,
  steps: [
    { agentId: 'codex' as const, role: 'Write', job: 'Write a friendly text' },
    { agentId: 'claude' as const, role: 'Check' },
  ],
};

describe('choosing a team', () => {
  it.each([
    ['Team', team()],
    ['Work It Out', team({ mode: 'council', lens: 'red-team', moderator: 'claude' })],
    ['Ask Selected', team({ mode: 'parallel' })],
    ['one agent', team({ mode: 'parallel', agents: ['grok'], jobs: {} })],
    ['Relay', team(RELAY)],
  ])('sets everything, so nothing counts as changed: %s', (_name, chosen) => {
    const [snapshot, setup] = setupAfter(chosen);
    expect(isChanged(snapshot, setup)).toBe(false);
  });

  it('keeps what a team does not decide', () => {
    expect(patchForTeam(team({ mode: 'council', lens: 'red-team' }), COUNCIL, null).councilConfig).toEqual({
      maxRounds: 3,
      anonymizePeers: false,
      lens: 'red-team',
      moderator: 'auto',
    });
  });

  it('starts without a folder that is gone, and does not call that a change', () => {
    const chosen = team({ workspaceId: 'p1' });
    expect(patchForTeam(chosen, COUNCIL, folder(true)).workspaceId).toBe('p1');
    const [snapshot, setup] = setupAfter(chosen, folder(false));
    expect(setup.workspaceId).toBeNull();
    expect(isChanged(snapshot, setup)).toBe(false);
  });

  it('notices what is changed afterwards, whatever order the agents were tapped in', () => {
    const [snapshot, setup] = setupAfter(team());
    expect(isChanged(snapshot, { ...setup, agents: ['claude', 'codex'] })).toBe(false);
    expect(isChanged(snapshot, { ...setup, agents: ['claude', 'codex', 'grok'] })).toBe(true);
    expect(isChanged(snapshot, { ...setup, quality: 'deep' })).toBe(true);
    expect(isChanged(snapshot, { ...setup, webAccess: false })).toBe(true);
    expect(isChanged(snapshot, { ...setup, intent: 'council' })).toBe(true);
    const [relay, steps] = setupAfter(team(RELAY));
    expect(isChanged(relay, { ...steps, relayConfig: [...steps.relayConfig].reverse() })).toBe(true);
  });

  it('knows whether another device chose something else', () => {
    expect(sameChoice(null, null)).toBe(true);
    expect(sameChoice(team(), team())).toBe(true);
    expect(sameChoice(team(), null)).toBe(false);
    expect(sameChoice(team(), team({ jobs: {} }))).toBe(false);
  });
});

describe('suggesting changes to files', () => {
  it('is off with another folder, and is never part of a team', () => {
    const choices = readChoices({ workspaceId: 'p1', changeFiles: true });
    expect(choices.changeFiles).toBe(true);
    const patch = patchForTeam(team({ workspaceId: 'p2' }), COUNCIL, null);
    expect(withFolderChange(patch, choices)).toMatchObject({ workspaceId: 'p2', changeFiles: false });
    const without = patchForTeam(team(), COUNCIL, null);
    expect(withFolderChange(without, choices)).toMatchObject({ workspaceId: null, changeFiles: false });
    // The same folder keeps what the owner allowed for it.
    const same = patchForTeam(team({ workspaceId: 'p1' }), COUNCIL, null);
    expect(withFolderChange(same, choices)).not.toHaveProperty('changeFiles');
    expect(withFolderChange({ webAccess: true }, choices)).toEqual({ webAccess: true });

    expect(readChoices(null).changeFiles).toBe(false);
    expect(TeamSettingsSchema.parse({ ...team(), changeFiles: true })).not.toHaveProperty('changeFiles');
  });
});

describe('making a team from what is chosen', () => {
  it('leaves nothing out and gives an unnamed step a name', () => {
    const [, setup] = setupAfter(team(RELAY));
    const made = teamFromSetup(
      { ...setup, relayConfig: [...setup.relayConfig, { agentId: 'grok', role: ' ' }] },
      'Mine',
    );
    expect(made.agents).toEqual(['codex', 'claude', 'grok']);
    expect(made.steps[2]).toEqual({ agentId: 'grok', role: 'Step 3' });
    expect(TeamSettingsSchema.safeParse(made).success).toBe(true);
  });

  it('has ideas that can be saved as they are, for any two agents and more', () => {
    const some: ProviderId[][] = [
      ['codex', 'claude', 'grok', 'antigravity'],
      ['claude', 'grok'],
      ['antigravity', 'grok'],
      ['codex', 'antigravity', 'grok'],
    ];
    for (const available of some) {
      const ideas = teamIdeas(available);
      expect(ideas.map(({ name }) => name)).toEqual(['For and against', 'Report with sources']);
      for (const idea of ideas) {
        expect(TeamSettingsSchema.parse(idea)).toEqual(idea);
        expect(idea.agents.every((id) => available.includes(id))).toBe(true);
      }
    }
    expect(teamIdeas(['claude'])).toEqual([]);
  });

  it('finds a free name for a copy, never too long', () => {
    expect(copyName('News', [])).toBe('Copy of News');
    expect(copyName('News', ['copy of  news', 'Copy of News 2'])).toBe('Copy of News 3');
    expect(copyName('x'.repeat(MAX_TEAM_NAME_CHARS), []).length).toBe(MAX_TEAM_NAME_CHARS);
  });
});

describe('the steps of a relay', () => {
  it('keeps the steps the app knows and takes other words as the instruction', () => {
    expect(withStepText({ agentId: 'claude', role: 'x', job: 'y' }, 'Critique')).toEqual({
      agentId: 'claude',
      role: 'Critique',
    });
    const long = 'Check every number against its source and write down what does not fit';
    const step = withStepText({ agentId: 'claude', role: '' }, long);
    expect(step.job).toBe(long);
    expect(step.role.length).toBeLessThanOrEqual(40);
    expect(step.role.endsWith('…')).toBe(true);
  });
});

describe('words about a team', () => {
  it('says how it works and who does what in one line', () => {
    expect(describeTeam(team({ quality: 'deep', workspaceId: 'p1' }), folder(true))).toBe(
      'Team · Deep · Web · Garden',
    );
    expect(describeTeam(team({ mode: 'parallel', agents: ['grok'], webAccess: false }), null)).toBe('Grok · Fast');
    expect(describeWho(team())).toBe('ChatGPT: Writes the text · Claude: Checks numbers and sources');
    expect(describeWho(team(RELAY))).toBe('ChatGPT: Write a friendly text → Claude: Check');
    expect(describeWho(team({ jobs: {} }))).toBe('ChatGPT and Claude');
  });

  it('names who is missing, and nobody when all are ready', () => {
    const health = (provider: ProviderId, patch: Partial<ProviderHealth> = {}) =>
      ({ provider, enabled: true, ready: true, authStatus: 'ok', circuitState: 'closed', ...patch }) as ProviderHealth;
    const out = health('codex', { ready: false, authStatus: 'expired' });
    expect(describeAbsent(['codex', 'claude'], [health('codex'), health('claude')])).toBeNull();
    expect(describeAbsent(['codex', 'claude'], [])).toBeNull();
    expect(describeAbsent(['codex', 'claude'], [out, health('claude')])).toBe(
      'ChatGPT needs a new login, so the other one works without ChatGPT.',
    );
    expect(describeAbsent(['codex'], [out, health('claude')])).toBe('ChatGPT needs a new login.');
    // The prompt box says that nobody is ready.
    expect(describeAbsent(['codex'], [out])).toBeNull();
    const spent = health('codex', { ready: false, circuitState: 'open_quota', resetsAtMs: Date.now() + 3_600_000 });
    expect(describeAbsent(['codex', 'claude'], [spent, health('claude')])).toMatch(
      /^ChatGPT is at its limit until .+, so the other one works/,
    );
    const off = health('grok', { enabled: false, ready: false });
    expect(describeAbsent(['codex', 'grok', 'claude'], [out, off, health('claude')])).toBe(
      'ChatGPT needs a new login and Grok is not set up on your Mac, so the other one works without them.',
    );
  });

  it('does not repeat who was missing when the last answer has just said so', () => {
    const spent = (untilMs: number) =>
      [
        { provider: 'claude', enabled: true, ready: true, authStatus: 'ok', circuitState: 'closed' },
        { provider: 'grok', enabled: true, ready: false, authStatus: 'ok', circuitState: 'open_quota', resetsAtMs: untilMs },
      ] as ProviderHealth[];
    const now = spent(Date.now() + 3_600_000);
    const team: ProviderId[] = ['claude', 'grok'];
    expect(describeAbsent(team, now, [{ agent: 'grok', why: 'limit' }])).toBeNull();
    expect(describeAbsent(team, now, [{ agent: 'grok', why: 'login' }])).toContain('Grok is at its limit');
    expect(describeAbsent(team, now, [{ agent: 'codex', why: 'limit' }])).toContain('Grok is at its limit');
  });

  it('shortens at a space', () => {
    expect(shorten('Checks  numbers', 40)).toBe('Checks numbers');
    expect(shorten('Checks numbers and sources', 20)).toBe('Checks numbers and…');
  });
});

describe('what a run remembers', () => {
  const run = (mode: RunRecord['mode'], configSnapshot: Record<string, unknown>) =>
    ({ mode, configSnapshot }) as unknown as RunRecord;

  it('finds the job of each agent, short', () => {
    const jobs = { claude: 'Checks every number against its source and says clearly what does not fit' };
    const withTeam = run('collaborate', { team: team({ jobs }) });
    expect(readJob(withTeam, 'claude')).toBe(jobs.claude);
    expect(describeJob(withTeam, 'claude')!.length).toBeLessThanOrEqual(70);
    expect(describeJob(withTeam, 'grok')).toBeNull();
    expect(describeJob(run('collaborate', {}), 'claude')).toBeNull();
    expect(readJob(run('relay', { relayConfig: RELAY.steps }), 'codex')).toBe('Write a friendly text');
    expect(readJob(run('relay', { relayConfig: RELAY.steps }), 'claude')).toBeNull();
  });
});
