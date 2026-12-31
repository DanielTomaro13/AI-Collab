import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES } from '../../shared/errors.js';
import { linkedOnes } from '../../shared/linked.js';
import {
  isBuiltIn,
  type AdapterTurnRequest,
  type AgentMap,
  type BuiltInId,
  type LinkedId,
  type ProviderHealth,
  type ProviderId,
  type TransportMode,
} from '../../shared/types.js';
import type { ProviderUsage, UsageOverview } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { ThreadEventBus } from '../orchestrator/event-bus.js';
import { ensureExternalSandboxDir, ensureIsolatedProviderDir, ensureStateDir, wrapWithSeatbelt } from '../sandbox/seatbelt.js';
import { agyCliEnv } from './antigravity.js';
import { ensureIsolatedGrokHome } from './grok.js';
import { buildScrubbedEnv, probeCliBinary, resolveBinaryOnPath, runNdjsonProcess } from './process-runner.js';
import type { AdapterRegistryLike, ProcessLifecycleCallbacks } from './types.js';
import {
  currentWindows,
  parseAgyUsage,
  parseCodexRateLimits,
  parseGrokUsage,
  parseJsonReport,
  windowFromRateLimit,
  type RateLimitEvent,
  type UsageAnswer,
} from './usage-readings.js';

/**
 * How much of each plan is left. Two sources, both official: what a CLI reports while it answers,
 * and its own usage command, run only when someone asks. No login file is ever read here.
 */

const ASK_TIMEOUT_MS = 15_000;
const MAX_REPORT_BYTES = 256 * 1024;
/** How often one provider's CLI is asked at most. */
export const USAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const SIGNED_OUT_RE =
  /not (?:signed|logged) in|(?:sign|log) ?in (?:to|first|again)|authentication (?:is )?required|unauthorized|(?:session|token) (?:has )?expired/i;

export interface AskPlanDeps {
  config: AppConfig;
  logger?: Logger;
  lifecycle?: ProcessLifecycleCallbacks;
  timeoutMs?: number;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  ok: boolean;
  timedOut: boolean;
}

interface CommandOptions {
  provider: BuiltInId;
  args: string[];
  /** The provider's own isolated folder. */
  homeDir: string;
  authDir?: string;
  env?: Record<string, string>;
  stdin?: string;
  /** Keeps stdin open and stops as soon as this line has been read. */
  until?: (line: string) => boolean;
}

/** A signed-out CLI may open a login page. Asking for usage from a phone must not do that on the Mac. */
function noBrowserEnv(sandboxDir: string): Record<string, string> {
  const dir = path.join(sandboxDir, 'no-browser');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['open', 'xdg-open']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  }
  return { PATH: `${dir}${path.delimiter}${buildScrubbedEnv().PATH}`, BROWSER: path.join(dir, 'open') };
}

/** Runs a usage command the way turns are run: minimal environment, own folder, Seatbelt, limits. */
async function runCommand(deps: AskPlanDeps, opts: CommandOptions): Promise<CommandResult> {
  const { config } = deps;
  const binary = resolveBinaryOnPath(config.providers[opts.provider].bin);
  if (!binary) return { stdout: '', stderr: '', ok: false, timedOut: false };

  const sandboxDir = ensureExternalSandboxDir(config.paths.sandboxDir);
  const wrapped = await wrapWithSeatbelt({
    mode: config.sandboxMode,
    binary,
    argv: opts.args,
    provider: opts.provider,
    sandboxDir,
    appDataDir: config.paths.dataDir,
    machinesDir: config.paths.machinesDir,
    grokHomeDir: config.paths.grokHomeDir,
    codexHomeDir: config.paths.codexHomeDir,
    repoDir: process.cwd(),
    providerWriteDir: opts.homeDir,
    ...(opts.authDir ? { providerAuthDir: opts.authDir } : {}),
  });
  if (wrapped.sandboxed) ensureStateDir(opts.provider);

  const timeoutMs = deps.timeoutMs ?? ASK_TIMEOUT_MS;
  const lines: string[] = [];
  for await (const ev of runNdjsonProcess({
    command: wrapped.command,
    args: wrapped.args,
    cwd: sandboxDir,
    prompt: opts.stdin ?? '',
    keepStdinOpen: opts.until !== undefined,
    runId: `usage-${opts.provider}`,
    provider: opts.provider,
    cmdBasename: wrapped.sandboxed ? 'sandbox-exec' : path.basename(binary),
    extraEnv: { ...config.cliEnv[opts.provider], ...noBrowserEnv(sandboxDir), ...opts.env },
    wallTimeoutMs: timeoutMs,
    stallTimeoutMs: timeoutMs,
    maxStdoutBytes: MAX_REPORT_BYTES,
    ...(deps.lifecycle ? { lifecycle: deps.lifecycle } : {}),
  })) {
    if (ev.type === 'line') {
      lines.push(ev.line);
      if (opts.until?.(ev.line)) return { stdout: ev.line, stderr: '', ok: true, timedOut: false };
      continue;
    }
    return {
      stdout: lines.join('\n'),
      stderr: ev.stderr,
      ok: ev.terminationReason === 'completed' && ev.code === 0,
      timedOut: ev.terminationReason === 'wall_timeout' || ev.terminationReason === 'stall_timeout',
    };
  }
  return { stdout: '', stderr: '', ok: false, timedOut: false };
}

function whyNoFigures(provider: ProviderId, result: CommandResult): string {
  const name = agentName(provider);
  if (result.timedOut) return `${name} did not answer in time. Try again in a few minutes.`;
  if (SIGNED_OUT_RE.test(`${result.stderr}\n${result.stdout}`)) {
    return `${name} is signed out. Sign in on your Mac, then try again.`;
  }
  return `${name} could not show its limits. Updating its command-line app on your Mac may help.`;
}

/** `agy usage` came with 1.5.22. Older versions could take the word for a prompt, so they are not asked. */
function supportsAgyUsage(version: string | undefined): boolean {
  const [major, minor, patch] = (version?.match(/(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
  if (major === undefined || minor === undefined || patch === undefined) return false;
  return major * 1e6 + minor * 1e3 + patch >= 1_005_022;
}

async function askAntigravity(deps: AskPlanDeps): Promise<UsageAnswer> {
  const { bin, models } = deps.config.providers.antigravity;
  const env = agyCliEnv();
  if (!supportsAgyUsage((await probeCliBinary(bin, { extraEnv: env })).version)) {
    return { note: 'Update the Antigravity command-line app on your Mac to version 1.5.22 or later to see its limits.' };
  }
  const result = await runCommand(deps, {
    provider: 'antigravity',
    args: ['usage', '--json'],
    homeDir: ensureIsolatedProviderDir(deps.config.paths.antigravityHomeDir, 'antigravity'),
    env,
  });
  const report = result.ok ? parseJsonReport(result.stdout) : null;
  const windows = report ? parseAgyUsage(report, [models.fast, models.deep], Date.now()) : [];
  if (windows.length > 0) return { windows };
  return { note: report ? 'Antigravity reports no limits for this account.' : whyNoFigures('antigravity', result) };
}

async function askGrok(deps: AskPlanDeps): Promise<UsageAnswer> {
  const homeDir = ensureIsolatedGrokHome(deps.config.paths.grokHomeDir, deps.logger);
  const result = await runCommand(deps, {
    provider: 'grok',
    args: ['usage', '--json'],
    homeDir,
    env: { GROK_HOME: homeDir, GROK_DISABLE_AUTOUPDATER: '1' },
  });
  const report = result.ok ? parseJsonReport(result.stdout) : null;
  const windows = report ? parseGrokUsage(report, Date.now()) : [];
  if (windows.length > 0) return { windows };
  if (/can't show your plan's usage here/i.test(result.stderr)) {
    return { note: 'Grok does not share its limits with other apps yet. To see them, open grok on your Mac and type /usage.' };
  }
  if (/managed by your team/i.test(result.stdout)) return { note: 'Your team manages the limits for Grok.' };
  return { note: report ? 'Grok reports no limits for this account.' : whyNoFigures('grok', result) };
}

async function askCodex(deps: AskPlanDeps): Promise<UsageAnswer> {
  const homeDir = ensureIsolatedProviderDir(deps.config.paths.codexHomeDir, 'codex');
  const requests = [
    {
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'ai_collab', title: 'AI-Collab', version: '1' }, capabilities: null },
    },
    { method: 'initialized' },
    { id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } },
  ];
  const result = await runCommand(deps, {
    provider: 'codex',
    // Plugins and apps are not needed here, and the CLI would download them first.
    args: ['app-server', '--disable', 'plugins', '--disable', 'apps'],
    homeDir,
    authDir: homeDir,
    env: { CODEX_HOME: homeDir },
    stdin: requests.map((r) => `${JSON.stringify(r)}\n`).join(''),
    until: (line) => parseJsonReport(line)?.id === 2,
  });
  const reply = result.ok ? parseJsonReport(result.stdout) : null;
  const windows = reply?.result ? parseCodexRateLimits(reply.result as Record<string, unknown>, Date.now()) : [];
  if (windows.length > 0) return { windows };
  if (/chatgpt authentication required/i.test(result.stdout)) {
    return { note: 'ChatGPT shows its limits only when you sign in with your ChatGPT plan.' };
  }
  return { note: reply?.result ? 'ChatGPT reports no limits for this account.' : whyNoFigures('codex', result) };
}

/** Claude has no such command; its CLI reports its limits with every answer. */
const ASK: AgentMap<(deps: AskPlanDeps) => Promise<UsageAnswer>> = {
  antigravity: askAntigravity,
  grok: askGrok,
  codex: askCodex,
};

export function canAskPlan(provider: ProviderId, transport: TransportMode): boolean {
  return transport === 'cli-oneshot' && ASK[provider] !== undefined;
}

/** Asks one provider's CLI for its current limits. Never throws. */
export async function askPlan(provider: ProviderId, deps: AskPlanDeps): Promise<UsageAnswer> {
  try {
    const answer = await ASK[provider]?.(deps);
    if (answer) return answer;
  } catch (err) {
    deps.logger?.warn('usage_check_failed', {
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return { note: `${agentName(provider)} could not show its limits.` };
}

// =============================================================================
// Readings from normal turns
// =============================================================================

export type RateLimitListener = (request: AdapterTurnRequest, event: RateLimitEvent) => void;

/** Stores each reading and tells the conversation when what people see has changed. */
export function createUsageRecorder(deps: {
  repo: Repository;
  eventBus: ThreadEventBus;
  logger?: Logger;
}): RateLimitListener {
  return ({ provider, threadId }, event) => {
    try {
      const now = Date.now();
      const stored = deps.repo.listUsageWindows(provider);
      const window = windowFromRateLimit(event, stored, now);
      if (!window) return;
      deps.repo.upsertUsageWindow(provider, window);

      const visible = (w: { utilization: number | null; resetsAtMs: number | null } | undefined) =>
        w && `${w.utilization === null ? '' : Math.round(w.utilization * 100)}/${w.resetsAtMs}`;
      if (visible(currentWindows(stored, now).find((w) => w.key === window.key)) === visible(window)) return;
      deps.eventBus.publish({
        threadId,
        type: 'usage.updated',
        payload: { provider, windows: currentWindows(deps.repo.listUsageWindows(provider), now) },
      });
    } catch (err) {
      // An answer must not fail because its usage could not be stored.
      deps.logger?.warn('usage_reading_not_stored', {
        provider,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

// =============================================================================
// Overview for the app
// =============================================================================

function isSetUp(health: ProviderHealth): boolean {
  return health.enabled && health.authStatus !== 'missing' && health.lastErrorCode !== ERROR_CODES.CLI_NOT_FOUND;
}

export interface UsageServiceDeps {
  repo: Repository;
  adapters: AdapterRegistryLike;
  now?: () => number;
}

export class UsageService {
  private readonly askedAt = new Map<ProviderId, number>();
  /** Why the last check of a provider gave no figures. */
  private readonly notes = new Map<ProviderId, { text: string; at: number }>();
  private refreshing: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: UsageServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  async getOverview(refresh = false): Promise<UsageOverview> {
    const providers = (await this.deps.adapters.getAllHealth()).filter(isSetUp).map((h) => h.provider);
    if (refresh) {
      // Two people tapping refresh share one round of checks.
      this.refreshing ??= this.refresh(providers).finally(() => {
        this.refreshing = null;
      });
      await this.refreshing;
    }
    const since = this.now() - WEEK_MS;
    const totals = this.deps.repo.getProviderTotals(since);
    const totalsOf = (provider: ProviderId) => totals[provider] ?? { messages: 0, inputTokens: 0, outputTokens: 0 };
    const linked = linkedOnes(this.deps.adapters.ids());
    return {
      providers: providers.map((provider) => ({ ...this.describe(provider), last7Days: totalsOf(provider) })),
      ...(linked.length > 0
        ? { linked: linked.map((id) => ({ ...this.describe(id), last7Days: { ...totalsOf(id), costUsd: this.spentOn(id, since) } })) }
        : {}),
    };
  }

  /** What a linked AI has cost in dollars. Answers that were stopped or broke off cost money as well. */
  private spentOn(id: LinkedId, since: number): number {
    const sql = `SELECT SUM(estimated_cost_usd) AS usd FROM messages WHERE role = 'assistant' AND agent_id = ? AND created_at >= ?`;
    return this.deps.repo.db.get<{ usd: number | null }>(sql, id, since)?.usd ?? 0;
  }

  private describe(provider: ProviderId): Omit<ProviderUsage, 'last7Days'> {
    const canRefresh = this.deps.adapters.canAskUsage?.(provider) ?? false;
    const windows = currentWindows(this.deps.repo.listUsageWindows(provider), this.now());
    const last = this.notes.get(provider);
    // A reading that came with a later answer settles what the last check could not tell.
    const note =
      last && !windows.some((w) => w.updatedAt > last.at)
        ? last.text
        : windows.length === 0
          ? this.whyEmpty(provider, canRefresh)
          : undefined;
    return { provider, windows, canRefresh, ...(note ? { note } : {}) };
  }

  private whyEmpty(provider: ProviderId, canRefresh: boolean): string {
    const name = agentName(provider);
    if (!isBuiltIn(provider)) return `${name} has no limits to show.`;
    if (this.deps.adapters.costsMoney(provider)) {
      return `${name} runs on a paid API key here, so there is no plan limit to show.`;
    }
    return canRefresh
      ? `Not checked yet. Refresh to ask ${name}.`
      : `${name} reports its limits when it answers. They appear here after its next answer.`;
  }

  /** One CLI at a time, and each at most once per interval, whoever asks. */
  private async refresh(providers: readonly ProviderId[]): Promise<void> {
    const { adapters, repo } = this.deps;
    for (const provider of providers) {
      const sinceLast = this.now() - (this.askedAt.get(provider) ?? -Infinity);
      // Negative after the clock was set back, which must not block checks until it catches up.
      if (sinceLast >= 0 && sinceLast < USAGE_REFRESH_INTERVAL_MS) continue;
      if (!adapters.askUsage || !adapters.canAskUsage?.(provider)) continue;
      this.askedAt.set(provider, this.now());
      const answer = await adapters.askUsage(provider);
      if ('note' in answer) {
        this.notes.set(provider, { text: answer.note, at: this.now() });
        continue;
      }
      this.notes.delete(provider);
      repo.replaceUsageWindows(provider, answer.windows);
    }
  }
}
