import { isToolOn, type ConnectionView } from '../../shared/connections.js';
import { shortWhere } from '../../shared/linked.js';
import { isBuiltIn, type BuiltInId, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import type { UsageOverview, UsageWindow } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import type { ActiveRun, AgentJob, AgentWork } from '../../shared/workload.js';
import { formatDay, getProviderChipBadge, isSetUp, listAvailableAgents } from './format.js';
import { linkedViews, sayMoney } from './linked.js';
import { isOutdated, toPercent } from './usage.js';
import { capital, formatCount, formatSpan, keepUnits, kindWords } from './work.js';

/* What the sheet "Your AIs" says about each of them. */

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * The four that are set up, then every linked AI, also one that is switched off, because its switch is on its page.
 * What an AI cost counts also after it was removed.
 */
export function listAis(providers: ProviderHealth[], usage: UsageOverview | null): ProviderId[] {
  const four = listAvailableAgents(providers).filter(isBuiltIn);
  const linked = linkedViews(providers).map(({ id }) => id);
  const cost = (usage?.providers ?? [])
    .filter(({ provider, last7Days }) => !isBuiltIn(provider) && last7Days.messages > 0)
    .map(({ provider }) => provider);
  return [...new Set<ProviderId>([...four, ...linked, ...cost])];
}

/** What it is at right now, and where. */
export interface AtWork {
  threadId: string;
  title: string;
  messageId: string | null;
  /** It can only go on after a yes of the owner. */
  waitsForYes: boolean;
}

/** Null unless a step of it really runs. One that waits for its turn is no work, and old news is not told. */
export function atWorkOn({ data, failed }: { data?: { now: ActiveRun[] }; failed: boolean }, agent: ProviderId): AtWork | null {
  const steps = (failed ? [] : (data?.now ?? [])).flatMap((run) =>
    run.steps
      .filter((step) => step.agentId === agent && step.state === 'working')
      .map((step) => ({
        threadId: run.threadId,
        title: run.threadTitle.trim() || 'New conversation',
        messageId: step.messageId,
        waitsForYes: step.waitsForYes === true,
      })),
  );
  return steps.find((step) => !step.waitsForYes) ?? steps[0] ?? null;
}

export const atWorkWords = ({ title, waitsForYes }: AtWork): string =>
  `${waitsForYes ? 'Waits for your yes' : 'At work'} in “${title}”`;

export type AiTone = 'ready' | 'working' | 'cooldown' | 'auth' | 'offline';

/** Whether it can answer now, in the words of every other place. Null while the Mac has not said it. */
export function aiState(
  agent: ProviderId,
  providers: readonly ProviderHealth[],
  work: AtWork | null,
): { words: string; tone: AiTone } | null {
  if (work) return { words: atWorkWords(work), tone: 'working' };
  if (providers.length === 0) return null;
  const health = providers.find(({ provider }) => provider === agent);
  if (!health || (!health.linked && !isBuiltIn(agent))) return { words: 'Not linked any more', tone: 'offline' };
  if (isBuiltIn(agent) && !isSetUp(health)) return { words: 'Not set up', tone: 'offline' };
  const { badgeText, statusClass } = getProviderChipBadge(health);
  return { words: badgeText ?? 'Ready', tone: statusClass };
}

/** The limit that is used up first. */
export function fullestLimit(usage: UsageOverview | null, agent: ProviderId, now = Date.now()): UsageWindow | null {
  const windows = usage?.providers.find(({ provider }) => provider === agent)?.windows ?? [];
  return windows
    .filter((window) => window.utilization !== null && !isOutdated(window, now))
    .reduce<UsageWindow | null>((top, window) => (!top || window.utilization! > top.utilization! ? window : top), null);
}

/** `5 hours, 42% used` */
export const limitWords = ({ label, utilization }: UsageWindow): string => `${label}, ${toPercent(utilization ?? 0)}% used`;

/** The line below a name when there is no bar: `DeepSeek, about $0.12 in 7 days`. Null: the Mac has not said it yet. */
export function aiLine(agent: ProviderId, providers: readonly ProviderHealth[], usage: UsageOverview | null): string | null {
  if (isBuiltIn(agent)) return usage && 'No figures yet.';
  const view = linkedViews(providers).find(({ id }) => id === agent);
  const money = sayMoney(agent, providers, usage);
  if (!view) return money;
  const where = capital(shortWhere(view));
  return money ? `${where}, ${lowerFirst(money)}` : where;
}

/** `Last 7 days: 14 answers, 22 min of work` */
export function weekWords(work: AgentWork | undefined): string {
  const { steps = 0, workingMs = 0 } = work ?? {};
  if (steps === 0 && workingMs === 0) return 'Nothing in the last 7 days.';
  const answers = steps > 0 ? `${formatCount(steps, 'answer')}, ` : '';
  return `Last 7 days: ${answers}${keepUnits(formatSpan(workingMs))} of work`;
}

/** `Answer, 2 min`, `By itself, 48 s` or `Check, did not finish` */
export function jobWords({ kind, status, workingMs, machineMs, byItself }: Pick<AgentJob, 'kind' | 'status' | 'workingMs' | 'machineMs' | 'byItself'>): string {
  const what = byItself === null ? kindWords(kind).short : 'By itself';
  if (status === 'streaming') return `${what}, at work now`;
  if (status !== 'completed') return `${what}, did not finish`;
  const inside = machineMs === undefined ? '' : `, ${formatSpan(machineMs)} of it in the workspace`;
  return `${what}, ${keepUnits(formatSpan(workingMs) + inside)}`;
}

/** `today 10:12`, `yesterday` or `Dec 12` */
export function jobDay(startedAt: number, now = Date.now()): string {
  const day = (ms: number) => new Date(ms).toDateString();
  const before = new Date(now);
  before.setDate(before.getDate() - 1);
  if (day(startedAt) === day(now)) {
    return `today ${new Date(startedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  }
  return day(startedAt) === before.toDateString() ? 'yesterday' : formatDay(startedAt, now);
}

/** `4 tools look things up, 2 ask first` */
export function toolWords({ tools }: Pick<ConnectionView, 'tools'>): string {
  if (tools.length === 0) return 'No tools';
  const on = tools.filter(isToolOn);
  const free = on.filter(({ rule }) => rule === 'free');
  const looking = free.filter(({ looks }) => looks).length;
  const said: Array<[count: number, one: string, many: string]> = [
    [looking, 'looks things up', 'look things up'],
    [free.length - looking, 'changes things without asking', 'change things without asking'],
    [on.length - free.length, 'asks first', 'ask first'],
  ];
  const parts = said
    .filter(([count]) => count > 0)
    .map(([count, one, many], i) => `${count}${i > 0 ? '' : count === 1 ? ' tool' : ' tools'} ${count === 1 ? one : many}`);
  return parts.join(', ') || 'All its tools are off';
}

const MODEL_SETTINGS: Record<BuiltInId, string> = {
  antigravity: 'ANTIGRAVITY',
  claude: 'CLAUDE',
  grok: 'GROK',
  codex: 'CODEX',
};

/** Where its models are chosen, in the words of the file on the Mac. */
export function modelSettings(agent: BuiltInId, transport: ProviderHealth['transport']): { fast: string; deep: string } {
  const start = `${MODEL_SETTINGS[agent]}${transport === 'api' ? '_API' : ''}_MODEL`;
  return { fast: `${start}_FAST`, deep: `${start}_DEEP` };
}

export const modelWords = (agent: ProviderId, model: string): string =>
  model === 'default' ? `chosen by the ${agentName(agent)} program` : model;

const BESIDE: Record<BuiltInId, string> = {
  claude: 'Claude does not read your own Claude settings or rules here, and it cannot write into its own memory.',
  grok: 'Grok works here in a folder of its own. Its own memory is switched off.',
  codex: 'ChatGPT works here in a folder of its own. Its own memory is switched off.',
  antigravity:
    'Antigravity also reads its own settings on your Mac (`~/.gemini`), with the rules you set there for its own app. It keeps a record there of what it was asked here. AI-Collab cannot see or change that. What it may use here stays as set above.',
};

/** What it knows or keeps besides what this app sends. Commands and folders stand between backticks. */
export function besideWords(agent: ProviderId, health: ProviderHealth | undefined): string {
  if (isBuiltIn(agent) && health?.transport !== 'api') return BESIDE[agent];
  const company = health?.linked?.place === 'company' ? shortWhere(health.linked) : null;
  return `It gets only what this app sends.${company ? ` What ${company} keeps of it is up to ${company}.` : ''}`;
}
