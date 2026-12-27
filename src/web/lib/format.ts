import {
  PROVIDER_IDS,
  type CouncilLens,
  type CritiqueVerdict,
  type MessageRecord,
  type ProviderHealth,
  type ProviderId,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
  type SynthesisVerdict,
} from '../../shared/types.js';

export interface AgentMeta {
  id: ProviderId;
  name: string;
  shortName: string;
  cliName: string;
  colorClass: string;
}

export const AGENT_META: Record<ProviderId, AgentMeta> = {
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'AGY',
    cliName: 'agy',
    colorClass: 'agent-antigravity',
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    shortName: 'Claude',
    cliName: 'claude',
    colorClass: 'agent-claude',
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    shortName: 'Grok',
    cliName: 'grok',
    colorClass: 'agent-grok',
  },
};

export const MODE_LABELS: Record<RunMode, { label: string; short: string; desc: string }> = {
  parallel: {
    label: 'Ask Selected',
    short: 'Parallel',
    desc: 'All toggled agents answer simultaneously',
  },
  council: {
    label: 'Work It Out',
    short: 'Council',
    desc: 'Isolated drafts → cross-critique → synthesized verdict',
  },
  relay: {
    label: 'Relay',
    short: 'Relay',
    desc: 'Sequential 1 → 2 → 3 handoff with custom roles',
  },
  collaborate: {
    label: 'Collaborate',
    short: 'Team',
    desc: 'Plan, specialist work, cross-review, and a converged answer',
  },
};

export const LENS_LABELS: Record<CouncilLens, { label: string; desc: string }> = {
  balanced: {
    label: 'Balanced Council',
    desc: 'Independent drafts, rigorous cross-critique, and balanced synthesis',
  },
  'red-team': {
    label: 'Red Team / Skeptic',
    desc: 'Stress-test assumptions, failure modes, and blind spots',
  },
  'architect-pragmatist': {
    label: 'Architect vs Pragmatist',
    desc: 'Balance long-term clean design against shipping pragmatism',
  },
  'fact-check': {
    label: 'Strict Fact-Check',
    desc: 'Challenge unsupported claims and flag uncertainty explicitly',
  },
};

export function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 45) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d`;
  return new Date(tsMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

export function formatTokens(input?: number | null, output?: number | null): string {
  const total = (input ?? 0) + (output ?? 0);
  if (total <= 0) return '';
  if (total < 1000) return `${total} tok`;
  return `${(total / 1000).toFixed(1)}k tok`;
}

export function formatCostUsd(cost?: number | null): string {
  if (cost == null || cost <= 0) return '';
  if (cost < 0.001) return '<$0.001';
  if (cost < 0.1) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatResetTime(resetsAtMs: number | null | undefined): string {
  if (!resetsAtMs) return '';
  const d = new Date(resetsAtMs);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function getTransportLabel(transport: string | null | undefined): string {
  switch (transport) {
    case 'cli-oneshot':
      return 'CLI';
    case 'acp-stdio':
      return 'ACP';
    case 'api':
      return 'API';
    case 'mock':
      return 'Mock';
    default:
      return '';
  }
}

export function getProviderChipBadge(health?: ProviderHealth): {
  statusClass: 'ready' | 'cooldown' | 'auth' | 'offline';
  badgeText: string | null;
} {
  if (!health) {
    return { statusClass: 'offline', badgeText: null };
  }
  if (!health.enabled) {
    return { statusClass: 'offline', badgeText: 'Off' };
  }
  if (health.authStatus === 'expired' || health.circuitState === 'open_auth') {
    return { statusClass: 'auth', badgeText: 'Auth' };
  }
  if (health.circuitState === 'open_quota') {
    const until = health.resetsAtMs ?? health.cooldownUntilMs;
    return {
      statusClass: 'cooldown',
      badgeText: until ? `Resets ${formatResetTime(until)}` : 'Capped',
    };
  }
  if (health.circuitState === 'open_infra') {
    return { statusClass: 'cooldown', badgeText: 'Cooldown' };
  }
  if (!health.ready) {
    return { statusClass: 'offline', badgeText: 'Unready' };
  }
  return { statusClass: 'ready', badgeText: null };
}

export function parseSynthesisVerdict(json: string | null | undefined): SynthesisVerdict | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<SynthesisVerdict>;
    if (
      parsed &&
      (parsed.consensus === 'unanimous' ||
        parsed.consensus === 'majority' ||
        parsed.consensus === 'split')
    ) {
      return parsed as SynthesisVerdict;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseCritiqueVerdict(json: string | null | undefined): CritiqueVerdict | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<CritiqueVerdict>;
    if (
      parsed &&
      (parsed.stance === 'kept' || parsed.stance === 'revised' || parsed.stance === 'merged')
    ) {
      return parsed as CritiqueVerdict;
    }
    return null;
  } catch {
    return null;
  }
}

export interface TurnGroup {
  key: string;
  run: RunRecord | null;
  promptMessage: MessageRecord | null;
  interjections: MessageRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  createdAt: number;
}

/**
 * Groups flat thread messages + runs + rounds into chronological visual turns.
 */
export function groupThreadTurns(
  runs: RunRecord[],
  rounds: RunRoundRecord[],
  messages: MessageRecord[]
): TurnGroup[] {
  const runMap = new Map<string, RunRecord>();
  for (const r of runs) runMap.set(r.id, r);

  const roundsByRun = new Map<string, RunRoundRecord[]>();
  for (const rd of rounds) {
    const list = roundsByRun.get(rd.runId) ?? [];
    list.push(rd);
    roundsByRun.set(rd.runId, list);
  }
  for (const list of roundsByRun.values()) {
    list.sort((a, b) => a.roundIndex - b.roundIndex);
  }

  const msgsByRun = new Map<string, MessageRecord[]>();
  const orphanMsgs: MessageRecord[] = [];
  const promptById = new Map<string, MessageRecord>();

  for (const m of messages) {
    if (m.role === 'user' && m.kind === 'prompt') {
      promptById.set(m.id, m);
    }
    if (m.runId && runMap.has(m.runId)) {
      const list = msgsByRun.get(m.runId) ?? [];
      list.push(m);
      msgsByRun.set(m.runId, list);
    } else if (m.role === 'user' && m.kind === 'prompt') {
      // Might be referenced via run.triggerMsgId
      orphanMsgs.push(m);
    } else {
      orphanMsgs.push(m);
    }
  }

  const claimedPromptIds = new Set<string>();
  const groups: TurnGroup[] = [];

  for (const run of runs) {
    const runMsgs = (msgsByRun.get(run.id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt);
    let promptMessage: MessageRecord | null = null;
    if (run.triggerMsgId && promptById.has(run.triggerMsgId)) {
      promptMessage = promptById.get(run.triggerMsgId) ?? null;
      if (promptMessage) claimedPromptIds.add(promptMessage.id);
    }
    if (!promptMessage) {
      const inlinePrompt = runMsgs.find((m) => m.role === 'user' && m.kind === 'prompt');
      if (inlinePrompt) {
        promptMessage = inlinePrompt;
        claimedPromptIds.add(inlinePrompt.id);
      }
    }

    const interjections = runMsgs.filter((m) => m.kind === 'interjection');
    const agentMsgs = runMsgs.filter(
      (m) => m.role !== 'user' && m.kind !== 'prompt' && m.kind !== 'interjection'
    );

    groups.push({
      key: run.id,
      run,
      promptMessage,
      interjections,
      rounds: roundsByRun.get(run.id) ?? [],
      messages: agentMsgs,
      createdAt: promptMessage?.createdAt ?? run.startedAt,
    });
  }

  for (const m of orphanMsgs) {
    if (claimedPromptIds.has(m.id)) continue;
    groups.push({
      key: `msg-${m.id}`,
      run: null,
      promptMessage: m.role === 'user' ? m : null,
      interjections: [],
      rounds: [],
      messages: m.role === 'user' ? [] : [m],
      createdAt: m.createdAt,
    });
  }

  groups.sort((a, b) => a.createdAt - b.createdAt);
  return groups;
}

export function isRunActive(status: RunRecord['status'] | null | undefined): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting_steer' ||
    status === 'paused_on_error'
  );
}

export function isMessageFinalized(status: MessageRecord['status'] | null | undefined): boolean {
  return status === 'completed' || status === 'error' || status === 'aborted' || status === 'interrupted';
}

/**
 * Day-1 default agent chips: prefer providers that report ready.
 * Mock mode and "none ready" keep all three so demos and empty health still work.
 */
export function selectDefaultAgentsFromHealth(providers: ProviderHealth[]): ProviderId[] {
  const mockMode = providers.some((p) => p.transport === 'mock');
  if (mockMode || providers.length === 0) {
    return [...PROVIDER_IDS];
  }
  const ready = PROVIDER_IDS.filter((id) => {
    const health = providers.find((p) => p.provider === id);
    return Boolean(health?.enabled && health.ready);
  });
  return ready.length > 0 ? ready : [...PROVIDER_IDS];
}
