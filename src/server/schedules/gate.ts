import { inBoth, type RunAgentAccess, type RunCeiling } from '../../shared/access.js';
import type { LibraryCode } from '../../shared/library-words.js';
import { chosenByItself, doesTasks, linkedOnes } from '../../shared/linked.js';
import { whyNotThere } from '../../shared/readiness.js';
import {
  needsFolder,
  needsWeb,
  SCHEDULE_LIMITS,
  type LackingConnection,
  type ProblemFacts,
  type ScheduledTask,
} from '../../shared/schedules.js';
import { PROVIDER_IDS, entriesOf, isBuiltIn, valuesOf, type AgentMap, type BuiltInId, type LinkedId, type ProviderId } from '../../shared/types.js';
import { castWorkflow, isNearlyUsedUp, orderAgents } from '../../shared/workflows.js';
import { projectPathProblem, snapshotRunAccess } from '../access.js';
import { currentWindows } from '../adapters/usage-readings.js';
import { UsageService } from '../adapters/usage.js';
import { plainName } from '../connections/results.js';
import { ConnectionStore, freeToolsFor, isOpen, toolKey } from '../connections/store.js';
import type { LinkedAi } from '../linked/types.js';
import { viewOf } from '../linked/view.js';
import type { ScheduleDeps } from './index.js';
import type { Line, ScheduleStore, StoredTask } from './store.js';
import type { World } from './world.js';

const DAY = 24 * 60 * 60_000;

/** Why a task cannot start now. */
export interface Hold {
  why: LibraryCode;
  about?: ProblemFacts;
}

/** Who may do a task, and who of them can answer now, best first. */
export interface Starters {
  who: ProviderId[];
  ready: ProviderId[];
  /** How many may still be asked today. */
  questions: number;
}

/** `pauses`: waiting does not help, the owner has to change something. */
export type GateAnswer = { hold: Hold; pauses: boolean } | { starters: Starters };

type Where = { webAccess: boolean; workspaceId: string | null; connections?: string[] };

/** The switches that the conversation of a task gets from it. */
export const whereOf = ({ web, projectId, connections }: ScheduledTask): Where => ({
  webAccess: web,
  workspaceId: projectId,
  connections,
});

const HOST_OF: Record<BuiltInId, string> = {
  antigravity: 'generativelanguage.googleapis.com',
  claude: 'api.anthropic.com',
  grok: 'api.x.ai',
  codex: 'chatgpt.com',
};

/** Those of the linked AIs that a task names, for itself or for one of its steps. */
export const linkedIn = ({ who, steps = [] }: Pick<ScheduledTask, 'who' | 'steps'>): LinkedId[] => [
  ...new Set(linkedOnes([...who, ...namedIn(steps)])),
];

const namedIn = (steps: ScheduledTask['steps'] = []): LinkedId[] =>
  linkedOnes(steps.flatMap(({ who }) => (typeof who === 'string' && who !== 'any' ? [who] : [])));

/** An own computer, at an address that means the same computer everywhere. */
export const canDoTasks = (ai: LinkedAi): boolean => doesTasks(viewOf(ai, { state: 'ready' }, [], 0));

const about = (agent: ProviderId | undefined): Pick<Hold, 'about'> => (agent ? { about: { agent } } : {});

/** Whether a task may start, and with whom. */
export class StartGate {
  private readonly usage: UsageService;

  constructor(
    private readonly deps: ScheduleDeps,
    private readonly store: ScheduleStore,
    private readonly world: World,
  ) {
    this.usage = new UsageService({ repo: deps.repo, adapters: deps.adapters, now: () => deps.clock.now() });
  }

  async look({ task, ceiling, threadId }: StoredTask, line: Line): Promise<GateAnswer> {
    const { repo, runner } = this.deps;
    const thread = threadId ? repo.getThread(threadId) : undefined;
    if (!thread || thread.archived) return { hold: { why: 'conversation_gone' }, pauses: true };
    if (runner.isBusy(thread.id) || repo.getActiveRun(thread.id)) return waits('busy');
    const gone = this.whoIsGone(task);
    if (gone) return { hold: { why: 'nobody_ready', ...about(gone) }, pauses: true };
    const plan = this.onPlan(task);
    const start = (agents: readonly ProviderId[]) => this.whoStarts(agents, task, thread, ceiling ?? {}, line);
    const isOffline = await this.isStillOffline(plan, line);
    const first = isOffline ? waits('offline') : await start(plan);
    if ('starters' in first) return first;
    // Own computers need no connection and have no limits. For anybody they do it while none of the four can.
    const own = task.who.length === 0 ? await this.standIns(task) : isOffline ? linkedOnes(plan) : [];
    const second = own.length > 0 ? await start(own) : first;
    return 'starters' in second ? second : first;
  }

  private async whoStarts(
    plan: readonly ProviderId[],
    task: ScheduledTask,
    thread: Where,
    ceiling: RunCeiling,
    line: Line,
  ): Promise<GateAnswer> {
    if (task.connections) await this.deps.adapters.learnVersions?.(plan);
    const allowed = this.whoMay(task, thread, ceiling, plan);
    if ('why' in allowed) return { hold: allowed, pauses: allowed.why !== 'nobody_ready' };
    const able = await this.whoCan(allowed.who, line.anyway);
    if ('why' in able) return { hold: able, pauses: false };
    // Nobody else takes a step that was given to a linked AI.
    const missing = namedIn(task.steps).find((id) => !able.ready.includes(id));
    if (missing) return { hold: { why: 'nobody_ready', ...about(missing) }, pauses: false };
    const ready = orderAgents(task.prefer, able.ready, await this.usage.getOverview());
    const questions = SCHEDULE_LIMITS.questionsPerDay - this.usedToday();
    const asks = task.steps ? castWorkflow(task.steps, ready).seats.length : 1;
    return asks > questions ? waits('daily_limit') : { starters: { who: allowed.who, ready, questions } };
  }

  usedToday(): number {
    return this.store.questionsSince(this.deps.clock.now() - DAY);
  }

  /** The removed AI without which a task can never run again. */
  whoIsGone(task: ScheduledTask): LinkedId | undefined {
    const isGone = (id: ProviderId) => !this.deps.adapters.has(id);
    return namedIn(task.steps).find(isGone) ?? (task.who.every(isGone) ? linkedOnes(task.who)[0] : undefined);
  }

  /** Those of `onPlan` with everything the task needs, under every limit there is, who do not cost money. */
  whoMay(
    task: ScheduledTask,
    thread: Where,
    ceiling: RunCeiling,
    onPlan: readonly ProviderId[] = [...this.onPlan(task), ...this.byThemselves(task)],
  ): Hold | { who: ProviderId[] } {
    if (onPlan.length === 0) return { why: 'nobody_ready', ...about(linkedIn(task)[0]) };
    if (task.projectId && this.isFolderGone(task.projectId)) return { why: 'folder_gone' };
    const access = this.allowedNow(onPlan, task, thread, ceiling);
    const withWeb = onPlan.filter((agent) => !needsWeb(task) || access[agent]?.web);
    if (withWeb.length === 0) return { why: 'not_allowed', about: { need: 'web' } };
    const withFolder = withWeb.filter((agent) => !needsFolder(task) || access[agent]?.files);
    if (withFolder.length === 0) return { why: 'not_allowed', about: { need: 'folder' } };
    const { connections = [] } = task;
    const isConnected = (agent: ProviderId) => connections.every((id) => access[agent]?.connections?.includes(id) && this.hasAgreed(agent, id, ceiling));
    const isAnotherNeeded = this.lacksConnection(task);
    const who = isAnotherNeeded ? [] : withFolder.filter(isConnected);
    if (who.length > 0) return { who };
    const lacks = this.lacksOf(connections, thread, ceiling);
    const named = lacks.length > 0 || isAnotherNeeded ? lacks : this.nobodyFor(connections);
    return { why: 'not_allowed', about: { need: 'connection', ...(named.length > 0 ? { lacks: named } : {}) } };
  }

  /** Without which connections it cannot run the next time, as far as that is known without asking a program. */
  lacking({ task, ceiling, threadId }: StoredTask): LackingConnection[] {
    const { connections = [] } = task;
    const thread = connections.length > 0 && threadId ? this.deps.repo.getThread(threadId) : undefined;
    if (!thread) return [];
    const lacks = this.lacksOf(connections, thread, ceiling ?? {});
    const agents = this.onPlan(task);
    const canAll = (agent: ProviderId) => connections.every((id) => this.hasAgreed(agent, id, ceiling ?? {}));
    return lacks.length > 0 || agents.length === 0 || agents.some(canAll) ? lacks : this.nobodyFor(connections);
  }

  /** A connection of which nothing is left that the owner agreed to is of no use. */
  private hasAgreed(agent: ProviderId, id: string, ceiling: RunCeiling): boolean {
    return inBoth(ceiling[agent]?.tools, freeToolsFor(this.deps.repo.db, agent, [id])).length > 0;
  }

  /** Those that cannot be used, whoever asks. The first reason counts, in the order in which the owner has to put them right. */
  private lacksOf(ids: readonly string[], thread: Where, ceiling: RunCeiling): LackingConnection[] {
    const store = new ConnectionStore(this.deps.repo.db);
    const agreed = new Set(valuesOf(ceiling).flatMap(({ tools = [] }) => tools));
    return ids.flatMap((id): LackingConnection[] => {
      const connection = store.get(id);
      if (!connection) return [{ name: null, why: 'gone' }];
      const { isOn, problem, tools } = connection;
      const isFree = tools.some((tool) => tool.rule === 'free' && isOpen(tool) && agreed.has(`${id}:${toolKey(tool)}`));
      const why =
        !isOn || problem?.kind === 'not_finished' ? 'off'
        : problem?.kind === 'sign_in' ? 'sign_in'
        : !thread.connections?.includes(id) ? 'off_here'
        : isFree ? null
        : 'asks';
      return why ? [{ name: plainName(connection.name), why }] : [];
    });
  }

  /** Each of them works, but none of the agents of the task can use all of them. */
  private nobodyFor(ids: readonly string[]): LackingConnection[] {
    const store = new ConnectionStore(this.deps.repo.db);
    return ids.map((id) => ({ name: plainName(store.get(id)!.name), why: 'no_agent' }));
  }

  /** Whether it needs a service that none of its connections is for. */
  private lacksConnection({ needs, connections = [] }: ScheduledTask): boolean {
    const needed = needs.filter((need) => need.startsWith('connection:')).map((need) => need.slice('connection:'.length));
    if (needed.length === 0) return false;
    const chosen = new ConnectionStore(this.deps.repo.db).list().filter(({ id }) => connections.includes(id));
    return needed.some((name) => !chosen.some(({ slug, service }) => slug === name || service === name));
  }

  /** The lower of what stood on the screen and what is allowed now. Changes to files never belong to it. */
  ceilingOf(task: ScheduledTask, shown: RunCeiling): RunCeiling {
    const access = this.allowedNow(this.onPlan(task), task, whereOf(task), shown);
    return Object.fromEntries(
      entriesOf(access).map(([agent, { web, files, connections }]) => [
        agent,
        { web, files, changes: false, ...this.toolsIn(agent, connections) },
      ]),
    );
  }

  /** Nobody is there to say yes, so only what runs without asking, and only what does today. */
  private toolsIn(agent: ProviderId, ids: readonly string[] = []): Pick<RunAgentAccess, 'connections' | 'tools'> {
    const tools = freeToolsFor(this.deps.repo.db, agent, ids);
    const connections = ids.filter((id) => tools.some((tool) => tool.startsWith(`${id}:`)));
    return connections.length > 0 ? { connections, tools } : {};
  }

  isSignedOut(sessionId: string | null): boolean {
    if (!sessionId) return false;
    const session = this.deps.repo.getSession(sessionId);
    return !session || session.revokedAt !== null || session.expiresAt <= this.deps.clock.now();
  }

  /** Whether a run that nobody answered ended because of the connection. */
  async lostConnection(agent: ProviderId): Promise<boolean> {
    if (!this.usesInternet(agent)) return false;
    return this.world.isOffline() || !(await this.world.canFind(HOST_OF[agent]));
  }

  /** Whom the owner put there, or the four when it may be anybody. */
  private onPlan(task: ScheduledTask): ProviderId[] {
    const { adapters } = this.deps;
    const { who } = task;
    return [
      ...PROVIDER_IDS.filter((agent) => (who.length === 0 || who.includes(agent)) && !adapters.costsMoney(agent)),
      ...linkedIn(task).filter((id) => this.doesTasks(id)),
    ];
  }

  /** Own computers that the app may ask by itself, for a task that anybody may do. */
  private byThemselves({ who }: ScheduledTask): LinkedId[] {
    const { adapters } = this.deps;
    return who.length > 0 ? [] : linkedOnes(adapters.ids()).filter((id) => adapters.linkedOf(id)?.byItself && this.doesTasks(id));
  }

  /** Those of them that answer now, with whoever has a step of its own. */
  private async standIns(task: ScheduledTask): Promise<ProviderId[]> {
    if (this.byThemselves(task).length === 0) return [];
    const ready = chosenByItself(await this.deps.adapters.getLinkedHealth(true), 'stand-in').map(({ provider }) => provider);
    return ready.length > 0 ? [...new Set([...ready, ...linkedOnes(this.onPlan(task))])] : [];
  }

  private doesTasks(id: LinkedId): boolean {
    const ai = this.deps.adapters.linkedOf(id);
    return ai !== null && canDoTasks(ai);
  }

  private allowedNow(
    agents: readonly ProviderId[],
    task: ScheduledTask,
    thread: Where,
    ceiling: RunCeiling,
  ): AgentMap<RunAgentAccess> {
    const { repo, adapters, config } = this.deps;
    // What the owner has agreed to is about the folder of the task, and not about another one.
    const workspaceId = thread.workspaceId === task.projectId ? task.projectId : null;
    const where = { ...thread, workspaceId, changeFiles: false };
    return snapshotRunAccess({ repo, adapters, config, thread: where, agents, ceiling }).agents;
  }

  private isFolderGone(projectId: string): boolean {
    const { repo, config } = this.deps;
    const project = repo.getProject(projectId);
    return !project || projectPathProblem(project.path, config) !== null;
  }

  /** Of the linked AIs only own computers do tasks, and they are reached without it. */
  private usesInternet(agent: ProviderId): agent is BuiltInId {
    return isBuiltIn(agent) && this.deps.adapters.getConfiguredTransport(agent) !== 'mock';
  }

  /** Whoever waits for the connection goes on when somebody can really be reached. */
  private async isStillOffline(agents: readonly ProviderId[], { why }: Line): Promise<boolean> {
    const agent = agents.find((one) => this.usesInternet(one));
    if (!agent) return false;
    return why === ('offline' satisfies LibraryCode) ? this.lostConnection(agent) : this.world.isOffline();
  }

  /** An unknown or an old reading of a limit does not stop anybody. */
  private isHighlyUsed(agent: ProviderId): boolean {
    const now = this.deps.clock.now();
    return isNearlyUsedUp(currentWindows(this.deps.repo.listUsageWindows(agent), now), now);
  }

  private async whoCan(agents: readonly ProviderId[], anyway: boolean): Promise<Hold | { ready: ProviderId[] }> {
    const healths = await Promise.all(agents.map((agent) => this.deps.adapters.getHealth(agent, !isBuiltIn(agent))));
    const states = healths.map((health) => ({ agent: health.provider, problem: whyNotThere(health) }));
    const able = states.filter(({ problem }) => !problem).map(({ agent }) => agent);
    const ready = able.filter((agent) => anyway || !this.isHighlyUsed(agent));
    if (ready.length > 0) return { ready };
    if (able.length > 0) return { why: 'left_for_you' };
    const [limit] = states
      .filter(({ problem }) => problem?.why === 'limit')
      .sort((a, b) => (a.problem?.untilMs ?? Infinity) - (b.problem?.untilMs ?? Infinity));
    if (limit) {
      const until = limit.problem?.untilMs;
      return { why: 'limit', about: { agent: limit.agent, ...(until ? { until } : {}) } };
    }
    const signedOut = states.find(({ agent, problem }) => isBuiltIn(agent) && problem?.why === 'login');
    if (signedOut) return { why: 'signed_out', ...about(signedOut.agent) };
    return { why: 'nobody_ready', ...about(agents.every((agent) => !isBuiltIn(agent)) ? agents[0] : undefined) };
  }
}

const waits = (why: LibraryCode): GateAnswer => ({ hold: { why }, pauses: false });
