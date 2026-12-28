import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PROVIDER_IDS,
  type AttachmentInput,
  type CouncilConfig,
  type MessageRecord,
  type ProfileRecord,
  type ProviderHealth,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RunMode,
  type RunRecord,
  type RunRoundRecord,
  type ThreadRecord,
  type ThreadSSEEvent,
  type ThreadSummary,
  type WorkItemRecord,
} from '../shared/types.js';
import { parseMentions } from '../shared/mentions.js';
import {
  ApiClientError,
  ThreadEventStream,
  api,
  generateIdempotencyKey,
  type AuthStatusResponse,
  type ConnectionState,
} from './lib/api.js';
import {
  AGENT_META,
  intentToRunMode,
  isComposerIntent,
  isMessageFinalized,
  isRunActive,
  listReadyProviders,
  mergeWorkItems,
  normalizeRunRecord,
  parseRouteDecision,
  parseSynthesisVerdict,
  runModeToIntent,
  selectDefaultAgentsFromHealth,
  showsAgentPicker,
  type ComposerIntent,
} from './lib/format.js';
import { deployedShellIsNewer } from './lib/pwa-update.js';
import {
  clearOfflineCache,
  consumePendingThreadId,
  loadCachedThreadSnapshot,
  loadCachedThreadsList,
  saveCachedThreadSnapshot,
  saveCachedThreadsList,
} from './lib/offline-cache.js';
import { AgentPickerBar } from './components/AgentPickerBar.js';
import { BriefSheet } from './components/BriefSheet.js';
import { Composer } from './components/Composer.js';
import { Feed } from './components/Feed.js';
import { FullscreenSheet } from './components/FullscreenSheet.js';
import type { FullscreenContent } from './components/MarkdownView.js';
import { ModeSheet } from './components/ModeSheet.js';
import { PairingView } from './components/PairingView.js';
import { ProfileSheet } from './components/ProfileSheet.js';
import { SettingsSheet, type ThemePref } from './components/SettingsSheet.js';
import { ThreadDrawer } from './components/ThreadDrawer.js';
import { TopBar } from './components/TopBar.js';

const THEME_STORAGE_KEY = 'ai_collab_theme';
const DRAFT_PREFIX = 'ai_collab_draft_';
const INTENT_PREFIX = 'ai_collab_intent_';

const DEFAULT_COUNCIL_CONFIG: CouncilConfig = {
  maxRounds: 2,
  anonymizePeers: true,
  lens: 'balanced',
  moderator: 'auto',
};

const DEFAULT_RELAY_CONFIG: RelayStepConfig[] = [
  { agentId: 'antigravity', role: 'Draft' },
  { agentId: 'claude', role: 'Critique' },
  { agentId: 'grok', role: 'Refine' },
];

interface ToastItem {
  id: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

function parseThreadIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/t\/([^/?#]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function readDraft(threadId: string | null): string {
  try {
    return localStorage.getItem(`${DRAFT_PREFIX}${threadId ?? 'new'}`) ?? '';
  } catch {
    return '';
  }
}

function storedIntentKey(threadId: string | null): string {
  return `${INTENT_PREFIX}${threadId ?? 'new'}`;
}

function hasStoredIntent(threadId: string | null): boolean {
  try {
    return localStorage.getItem(storedIntentKey(threadId)) != null;
  } catch {
    return false;
  }
}

function readStoredIntent(threadId: string | null): ComposerIntent {
  try {
    const saved = localStorage.getItem(storedIntentKey(threadId));
    if (isComposerIntent(saved)) return saved;
  } catch {
    // Ignore storage errors
  }
  return 'auto';
}

function writeStoredIntent(threadId: string | null, intent: ComposerIntent): void {
  try {
    localStorage.setItem(`${INTENT_PREFIX}${threadId ?? 'new'}`, intent);
  } catch {
    // Ignore storage errors
  }
}

function writeDraft(threadId: string | null, value: string): void {
  try {
    const key = `${DRAFT_PREFIX}${threadId ?? 'new'}`;
    if (value) {
      localStorage.setItem(key, value);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

function clearAllDrafts(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(DRAFT_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

function isMessageRecord(value: unknown): value is MessageRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Partial<MessageRecord>;
  return typeof rec.id === 'string' && typeof rec.content === 'string';
}

function readRunPromptMessage(payload: Record<string, unknown>): MessageRecord | undefined {
  const candidate = payload.userMessage ?? payload.promptMessage;
  return isMessageRecord(candidate) ? candidate : undefined;
}

function buildQueuedSteerMessage(
  ev: ThreadSSEEvent,
  messageId: string,
  content: string
): MessageRecord {
  return {
    id: messageId,
    threadId: ev.threadId,
    runId: ev.runId ?? (typeof ev.payload.runId === 'string' ? ev.payload.runId : null),
    roundId: typeof ev.payload.roundId === 'string' ? ev.payload.roundId : null,
    role: 'user',
    kind: 'interjection',
    agentId: null,
    transportMode: null,
    modelId: null,
    stepRoleLabel: null,
    content,
    thinking: '',
    parsedVerdictJson: null,
    status: 'completed',
    errorCode: null,
    errorDetail: null,
    starred: false,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    ttftMs: null,
    latencyMs: null,
    estimatedCostUsd: null,
    citations: [],
    activity: [],
    createdAt: ev.createdAt,
    updatedAt: ev.createdAt,
  };
}

const TAILSCALE_HTTPS_ACCESS_HINT =
  'Open the Tailscale HTTPS URL for this Mac (https://<your-mac>.<your-tailnet>.ts.net) instead of http://127.0.0.1:8787. This origin is missing Tailscale-User-Login, so pairing cannot succeed here.';

export function App() {
  // Auth state
  const [authLoading, setAuthLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [pairingInProgress, setPairingInProgress] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [authAccessError, setAuthAccessError] = useState<string | null>(null);

  // Navigation & Theme
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() =>
    parseThreadIdFromPath(window.location.pathname)
  );
  const [themePref, setThemePref] = useState<ThemePref>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore
    }
    return 'system';
  });

  // Core Data
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThread, setActiveThread] = useState<ThreadRecord | null>(null);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [rounds, setRounds] = useState<RunRoundRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [workItems, setWorkItems] = useState<WorkItemRecord[]>([]);
  const [latestSeq, setLatestSeq] = useState(0);
  const [escalatingRunId, setEscalatingRunId] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderHealth[]>([]);
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const [servingOfflineCache, setServingOfflineCache] = useState(false);

  // Composer & Controls
  const [selectedAgents, setSelectedAgents] = useState<ProviderId[]>([
    'antigravity',
    'claude',
    'grok',
  ]);
  const [intent, setIntent] = useState<ComposerIntent>(() => readStoredIntent(activeThreadId));
  const [quality, setQuality] = useState<QualityTier>('fast');
  const [councilConfig, setCouncilConfig] = useState<CouncilConfig>(DEFAULT_COUNCIL_CONFIG);
  const [relayConfig, setRelayConfig] = useState<RelayStepConfig[]>(DEFAULT_RELAY_CONFIG);
  const [draft, setDraft] = useState<string>(() => readDraft(activeThreadId));
  const [sending, setSending] = useState(false);

  // Connection & UI Sheets
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [modeSheetOpen, setModeSheetOpen] = useState(false);
  const [briefSheetOpen, setBriefSheetOpen] = useState(false);
  const [briefSaving, setBriefSaving] = useState(false);
  const [previousBriefMd, setPreviousBriefMd] = useState<string | null>(null);
  const [profileSheetOpen, setProfileSheetOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'general' | 'devices' | 'tokens'>('general');
  const [fullscreenItem, setFullscreenItem] = useState<FullscreenContent | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [waitingSw, setWaitingSw] = useState<ServiceWorker | null>(null);
  const [shellUpdateAvailable, setShellUpdateAvailable] = useState(false);

  const streamRef = useRef<ThreadEventStream | null>(null);
  const pendingDeleteTimers = useRef<Map<string, number>>(new Map());
  const activeThreadIdRef = useRef(activeThreadId);
  const agentSelectionLockedRef = useRef(false);
  const healthDefaultsAppliedRef = useRef(false);
  const escalateLockRef = useRef(false);
  const activeRunRef = useRef<RunRecord | null>(null);
  const swRegistrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const shellReloadLockRef = useRef(false);
  activeThreadIdRef.current = activeThreadId;
  const mode = intentToRunMode(intent);

  const pushToast = useCallback(
    (message: string, opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, message, actionLabel: opts?.actionLabel, onAction: opts?.onAction }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, opts?.durationMs ?? 3500);
    },
    []
  );

  // Sync URL with History API
  const navigateToThread = useCallback((threadId: string | null, replace = false) => {
    setActiveThreadId(threadId);
    const targetPath = threadId ? `/t/${encodeURIComponent(threadId)}` : '/';
    if (window.location.pathname !== targetPath) {
      if (replace) {
        window.history.replaceState(null, '', targetPath);
      } else {
        window.history.pushState(null, '', targetPath);
      }
    }
  }, []);

  // Theme application
  useEffect(() => {
    const root = document.documentElement;
    if (themePref === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', themePref);
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePref);
    } catch {
      // Ignore
    }
  }, [themePref]);

  // visualViewport keyboard clearance handler (sets --app-height CSS custom property)
  useEffect(() => {
    const updateViewportHeight = () => {
      const vv = window.visualViewport;
      const height = vv ? vv.height : window.innerHeight;
      const offsetTop = vv ? vv.offsetTop : 0;
      document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
      document.documentElement.style.setProperty('--app-offset-top', `${Math.round(offsetTop)}px`);
    };

    updateViewportHeight();
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', updateViewportHeight);
      vv.addEventListener('scroll', updateViewportHeight);
    }
    window.addEventListener('resize', updateViewportHeight);

    return () => {
      if (vv) {
        vv.removeEventListener('resize', updateViewportHeight);
        vv.removeEventListener('scroll', updateViewportHeight);
      }
      window.removeEventListener('resize', updateViewportHeight);
    };
  }, []);

  // Service Worker registration + deferred update flow + push click message listener
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const hadController = Boolean(navigator.serviceWorker.controller);

    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; threadId?: string } | null;
      if (data?.type === 'NAVIGATE_THREAD' && data.threadId) {
        navigateToThread(data.threadId);
      }
    };
    navigator.serviceWorker.addEventListener('message', handleSwMessage);

    let refreshing = false;
    const handleControllerChange = () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);

    const applyIdleUpdate = (waiting: ServiceWorker | null, shellNewer: boolean) => {
      if (activeRunRef.current) {
        if (waiting) setWaitingSw(waiting);
        if (shellNewer) setShellUpdateAvailable(true);
        return;
      }
      if (waiting) {
        waiting.postMessage({ type: 'SKIP_WAITING' });
        return;
      }
      if (shellNewer && !shellReloadLockRef.current) {
        shellReloadLockRef.current = true;
        window.location.reload();
      }
    };

    const checkForAppUpdate = async () => {
      const reg = swRegistrationRef.current;
      if (reg) {
        try {
          await reg.update();
        } catch {
          // Ignore update check failures while offline
        }
        if (reg.waiting) setWaitingSw(reg.waiting);
      }
      const shellNewer = import.meta.env.PROD ? await deployedShellIsNewer() : false;
      if (shellNewer) setShellUpdateAvailable(true);
      applyIdleUpdate(reg?.waiting ?? null, shellNewer);
    };

    const onForeground = () => {
      if (document.visibilityState === 'visible') {
        void checkForAppUpdate();
      }
    };

    if (import.meta.env.PROD) {
      void navigator.serviceWorker
        .register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .then((reg) => {
          swRegistrationRef.current = reg;
          if (reg.waiting) {
            setWaitingSw(reg.waiting);
          }
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                setWaitingSw(installing);
                applyIdleUpdate(installing, false);
              }
            });
          });
          void checkForAppUpdate();
        })
        .catch(() => {
          // Ignore SW registration failure on non-HTTPS dev origins
        });
    }

    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener('pageshow', onForeground);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener('pageshow', onForeground);
    };
  }, [navigateToThread]);

  // Browser back/forward + manifest shortcut preset parsing + iOS cold-start push deep-link
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const preset = params.get('preset');
    if (preset === 'council') {
      setIntent('council');
      writeStoredIntent(activeThreadId, 'council');
      setSelectedAgents(['antigravity', 'claude', 'grok']);
      agentSelectionLockedRef.current = true;
    } else if (preset === 'all3') {
      setIntent('parallel');
      writeStoredIntent(activeThreadId, 'parallel');
      setSelectedAgents(['antigravity', 'claude', 'grok']);
      agentSelectionLockedRef.current = true;
    }

    // Check iOS cold-start IndexedDB pendingThreadId
    void consumePendingThreadId().then((pendingId) => {
      if (pendingId) {
        navigateToThread(pendingId, true);
      }
    });

    const onPopState = () => {
      setActiveThreadId(parseThreadIdFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [navigateToThread]);

  // Sync draft when switching threads
  useEffect(() => {
    setDraft(readDraft(activeThreadId));
    const params = new URLSearchParams(window.location.search);
    const preset = params.get('preset');
    if (preset === 'council') {
      setIntent('council');
      return;
    }
    if (preset === 'all3') {
      setIntent('parallel');
      return;
    }
    setIntent(readStoredIntent(activeThreadId));
  }, [activeThreadId]);

  const handleDraftChange = useCallback(
    (value: string) => {
      setDraft(value);
      writeDraft(activeThreadId, value);
    },
    [activeThreadId]
  );

  // Initial Auth + QR Fragment Exchange
  const checkAuthAndBootstrap = useCallback(async () => {
    setAuthLoading(true);
    setAuthAccessError(null);
    try {
      // Check #token=... QR pairing fragment and strip immediately from URL/history
      const hash = window.location.hash;
      const tokenMatch = hash.match(/token=([^&]+)/);
      if (tokenMatch?.[1]) {
        const token = decodeURIComponent(tokenMatch[1]);
        window.history.replaceState(
          null,
          '',
          window.location.pathname + window.location.search
        );
        setPairingInProgress(true);
        try {
          await api.pairWithToken(token);
        } catch (err) {
          setPairingError(
            err instanceof Error ? err.message : 'QR pairing token invalid or expired.'
          );
        } finally {
          setPairingInProgress(false);
        }
      }

      const status = await api.getAuthStatus();
      setAuthStatus({ ...status, offlineCache: false });
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 403) {
        setAuthStatus({ authenticated: false, offlineCache: false });
        setAuthAccessError(
          err.actionHint
            ? `${TAILSCALE_HTTPS_ACCESS_HINT} ${err.message} — ${err.actionHint}`
            : `${TAILSCALE_HTTPS_ACCESS_HINT} ${err.message}`
        );
        return;
      }

      // If offline, allow cached read-only view if cached threads exist
      const cached = await loadCachedThreadsList();
      if (cached && cached.length > 0) {
        setThreads(cached);
        setServingOfflineCache(true);
        setAuthStatus({ authenticated: false, offlineCache: true });
        setConnectionState(navigator.onLine ? 'unreachable' : 'offline');
      } else {
        setAuthStatus({ authenticated: false, offlineCache: false });
      }
    } finally {
      setAuthLoading(false);
    }
  }, []);

  useEffect(() => {
    void checkAuthAndBootstrap();
  }, [checkAuthAndBootstrap]);

  // Refresh threads, providers, profiles
  const refreshThreads = useCallback(async () => {
    try {
      const list = await api.listThreads();
      setThreads(list);
      setServingOfflineCache(false);
      void saveCachedThreadsList(list);

      // Update app badge with total unread count
      const totalUnread = list.reduce((sum, t) => sum + (t.unreadCount || 0), 0);
      if (typeof navigator !== 'undefined' && 'setAppBadge' in navigator) {
        const nav = navigator as Navigator & {
          setAppBadge?: (n?: number) => Promise<void>;
          clearAppBadge?: () => Promise<void>;
        };
        if (totalUnread > 0) {
          void nav.setAppBadge?.(totalUnread).catch(() => {});
        } else {
          void nav.clearAppBadge?.().catch(() => {});
        }
      }
    } catch {
      const cached = await loadCachedThreadsList();
      if (cached) {
        setThreads(cached);
        setServingOfflineCache(true);
      }
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const list = await api.getProvidersHealth();
      setProviders(list);
      if (
        !healthDefaultsAppliedRef.current &&
        !agentSelectionLockedRef.current &&
        !activeThreadIdRef.current
      ) {
        healthDefaultsAppliedRef.current = true;
        setSelectedAgents(selectDefaultAgentsFromHealth(list));
      }
    } catch {
      // Keep last known health
    }
  }, []);

  const handleReconnectProvider = useCallback(
    async (provider: ProviderId) => {
      const name = AGENT_META[provider].name;
      try {
        const health = await api.resetProvider(provider);
        setProviders((prev) => prev.map((h) => (h.provider === provider ? health : h)));
        pushToast(
          health.ready
            ? `${name} is back on. Your next message will check the login.`
            : `${name} is still not ready. Run npm run doctor on your Mac.`
        );
      } catch (err) {
        pushToast(err instanceof Error ? err.message : `Could not reconnect ${name}`);
      }
    },
    [pushToast]
  );

  const refreshProfiles = useCallback(async () => {
    try {
      const list = await api.listProfiles();
      setProfiles(list);
    } catch {
      // Ignore
    }
  }, []);

  const canUseLiveSession = Boolean(authStatus?.authenticated);
  const canViewApp = Boolean(authStatus?.authenticated || authStatus?.offlineCache);

  useEffect(() => {
    if (!canUseLiveSession) return;
    void refreshThreads();
    void refreshHealth();
    void refreshProfiles();
  }, [canUseLiveSession, refreshThreads, refreshHealth, refreshProfiles]);

  // Load active thread snapshot
  const loadThreadSnapshot = useCallback(
    async (threadId: string): Promise<number> => {
      try {
        const data = await api.getThread(threadId);
        setActiveThread(data.thread);
        setRuns((data.runs ?? []).map(normalizeRunRecord));
        setRounds(data.rounds ?? []);
        setMessages(data.messages ?? []);
        setWorkItems(Array.isArray(data.workItems) ? data.workItems : []);
        setLatestSeq(data.latestSeq);
        agentSelectionLockedRef.current = true;
        setSelectedAgents(
          data.thread.defaultAgents.length > 0
            ? data.thread.defaultAgents
            : ['antigravity', 'claude', 'grok']
        );
        setQuality(data.thread.defaultQuality);
        if (!hasStoredIntent(threadId)) {
          const hydrated = runModeToIntent(data.thread.defaultMode);
          if (hydrated === 'team' || hydrated === 'council' || hydrated === 'relay') {
            setIntent(hydrated);
            writeStoredIntent(threadId, hydrated);
          }
        }
        setCouncilConfig(data.thread.councilConfig);
        if (data.thread.relayConfig.length > 0) {
          setRelayConfig(data.thread.relayConfig);
        }
        setServingOfflineCache(false);

        void saveCachedThreadSnapshot({
          threadId,
          thread: data.thread,
          runs: (data.runs ?? []).map(normalizeRunRecord),
          rounds: data.rounds ?? [],
          messages: data.messages ?? [],
          workItems: Array.isArray(data.workItems) ? data.workItems : [],
          latestSeq: data.latestSeq,
        });

        if (data.latestSeq > data.thread.lastReadSeq) {
          void api.markThreadRead(threadId, data.latestSeq).catch(() => {});
          setThreads((prev) =>
            prev.map((t) =>
              t.id === threadId ? { ...t, unreadCount: 0, lastReadSeq: data.latestSeq } : t
            )
          );
        }
        return data.latestSeq;
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 404) {
          navigateToThread(null, true);
          return 0;
        }
        const cached = await loadCachedThreadSnapshot(threadId);
        if (cached) {
          setActiveThread(cached.thread);
          setRuns((cached.runs ?? []).map(normalizeRunRecord));
          setRounds(cached.rounds ?? []);
          setMessages(cached.messages ?? []);
          setWorkItems(Array.isArray(cached.workItems) ? cached.workItems : []);
          setLatestSeq(cached.latestSeq ?? 0);
          setServingOfflineCache(true);
          return cached.latestSeq;
        }
        return 0;
      }
    },
    [navigateToThread]
  );

  // Apply incoming SSE event incrementally
  const applySseEvent = useCallback(
    (ev: ThreadSSEEvent) => {
      setLatestSeq((prev) => Math.max(prev, ev.seq));
      const p = ev.payload;

      switch (ev.type) {
        case 'run.routed': {
          const run = p.run as RunRecord | undefined;
          const routeDecision = parseRouteDecision(p.routeDecision);
          if (run) {
            const normalized = normalizeRunRecord(run);
            const nextRun =
              routeDecision && !parseRouteDecision(normalized.configSnapshot?.routing)
                ? {
                    ...normalized,
                    configSnapshot: { ...normalized.configSnapshot, routing: routeDecision },
                  }
                : normalized;
            setRuns((prev) =>
              prev.some((r) => r.id === nextRun.id)
                ? prev.map((r) => (r.id === nextRun.id ? { ...r, ...nextRun } : r))
                : [...prev, nextRun]
            );
          } else if (ev.runId && routeDecision) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === ev.runId
                  ? {
                      ...r,
                      configSnapshot: { ...(r.configSnapshot ?? {}), routing: routeDecision },
                    }
                  : r
              )
            );
          }
          break;
        }

        case 'run.started': {
          const run = p.run as RunRecord | undefined;
          const promptMessage = readRunPromptMessage(p);
          const routeDecision = parseRouteDecision(p.routeDecision);
          if (run) {
            const normalized = normalizeRunRecord(run);
            const nextRun =
              routeDecision && !parseRouteDecision(normalized.configSnapshot?.routing)
                ? {
                    ...normalized,
                    configSnapshot: { ...normalized.configSnapshot, routing: routeDecision },
                  }
                : normalized;
            setRuns((prev) =>
              prev.some((r) => r.id === nextRun.id)
                ? prev.map((r) => (r.id === nextRun.id ? { ...r, ...nextRun } : r))
                : [...prev, nextRun]
            );
          }
          if (promptMessage) {
            setMessages((prev) =>
              prev.some((m) => m.id === promptMessage.id) ? prev : [...prev, promptMessage]
            );
          }
          void refreshThreads();
          break;
        }

        case 'run.degraded':
        case 'run.paused':
        case 'run.completed':
        case 'run.interrupted': {
          const run = p.run as RunRecord | undefined;
          const status = (p.status as RunRecord['status'] | undefined) ?? run?.status;
          const runId = (p.runId as string | undefined) ?? ev.runId ?? run?.id;
          if (run) {
            const normalized = normalizeRunRecord(run);
            setRuns((prev) =>
              prev.some((r) => r.id === normalized.id)
                ? prev.map((r) =>
                    r.id === normalized.id
                      ? {
                          ...r,
                          ...normalized,
                          configSnapshot: {
                            ...r.configSnapshot,
                            ...normalized.configSnapshot,
                            routing:
                              parseRouteDecision(normalized.configSnapshot?.routing) ??
                              r.configSnapshot?.routing,
                          },
                        }
                      : r
                  )
                : [...prev, normalized]
            );
          } else if (runId && status) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === runId
                  ? {
                      ...r,
                      status,
                      errorMessage:
                        typeof p.errorMessage === 'string' ? p.errorMessage : r.errorMessage,
                      finishedAt:
                        ev.type === 'run.completed' || ev.type === 'run.interrupted'
                          ? Date.now()
                          : r.finishedAt,
                    }
                  : r
              )
            );
          }
          if (ev.type === 'run.completed' || ev.type === 'run.interrupted') {
            void refreshThreads();
            if (activeThreadId) {
              void api.markThreadRead(activeThreadId, ev.seq).catch(() => {});
            }
          }
          break;
        }

        case 'round.started':
        case 'round.completed': {
          const round = p.round as RunRoundRecord | undefined;
          if (round) {
            setRounds((prev) =>
              prev.some((r) => r.id === round.id)
                ? prev.map((r) => (r.id === round.id ? { ...r, ...round } : r))
                : [...prev, round]
            );
          } else if (typeof p.roundId === 'string') {
            const roundId = p.roundId;
            const status =
              (p.status as RunRoundRecord['status'] | undefined) ??
              (ev.type === 'round.completed' ? 'completed' : 'running');
            setRounds((prev) =>
              prev.map((r) =>
                r.id === roundId
                  ? {
                      ...r,
                      status,
                      finishedAt:
                        ev.type === 'round.completed' ? (r.finishedAt ?? Date.now()) : r.finishedAt,
                    }
                  : r
              )
            );
          }
          break;
        }

        case 'message.started': {
          const msg = p.message as MessageRecord | undefined;
          if (msg) {
            setMessages((prev) =>
              prev.some((m) => m.id === msg.id)
                ? prev.map((m) => (m.id === msg.id ? msg : m))
                : [...prev, msg]
            );
          }
          break;
        }

        case 'message.delta': {
          const messageId = p.messageId as string | undefined;
          const text = typeof p.text === 'string' ? p.text : typeof p.delta === 'string' ? p.delta : '';
          if (messageId && text) {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== messageId || isMessageFinalized(m.status)) return m;
                return { ...m, content: m.content + text };
              })
            );
          }
          break;
        }

        case 'message.thinking': {
          const messageId = p.messageId as string | undefined;
          const text = typeof p.text === 'string' ? p.text : typeof p.delta === 'string' ? p.delta : '';
          if (messageId && text) {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== messageId || isMessageFinalized(m.status)) return m;
                return { ...m, thinking: m.thinking + text };
              })
            );
          }
          break;
        }

        case 'message.done': {
          const msg = p.message as MessageRecord | undefined;
          if (msg) {
            setMessages((prev) =>
              prev.some((m) => m.id === msg.id)
                ? prev.map((m) => (m.id === msg.id ? msg : m))
                : [...prev, msg]
            );
          } else if (typeof p.messageId === 'string') {
            const id = p.messageId;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === id
                  ? {
                      ...m,
                      status: (p.status as MessageRecord['status']) ?? 'completed',
                      content: typeof p.content === 'string' ? p.content : m.content,
                      parsedVerdictJson:
                        typeof p.parsedVerdictJson === 'string'
                          ? p.parsedVerdictJson
                          : m.parsedVerdictJson,
                    }
                  : m
              )
            );
          }
          break;
        }

        case 'steer.queued':
        case 'steer.applied': {
          const msg = isMessageRecord(p.message) ? p.message : undefined;
          const queuedId = typeof p.messageId === 'string' ? p.messageId : undefined;
          const queuedContent = typeof p.content === 'string' ? p.content : undefined;
          const steerMessage =
            msg ??
            (ev.type === 'steer.queued' && queuedId && queuedContent
              ? buildQueuedSteerMessage(ev, queuedId, queuedContent)
              : undefined);
          if (steerMessage) {
            setMessages((prev) =>
              prev.some((m) => m.id === steerMessage.id) ? prev : [...prev, steerMessage]
            );
          }
          if (
            ev.type === 'steer.applied' &&
            typeof p.appliedTo === 'string' &&
            p.appliedTo !== 'queued'
          ) {
            pushToast(`Steer applied to ${p.appliedTo}`);
          }
          break;
        }

        case 'decision.resolved': {
          const messageId = p.messageId as string | undefined;
          const resolvedOptionId = p.optionId as string | undefined;
          const resolvedLabel = p.label as string | undefined;
          if (messageId && resolvedOptionId) {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== messageId) return m;
                const verdict = parseSynthesisVerdict(m.parsedVerdictJson);
                if (!verdict?.decision_card) return m;
                const updated = {
                  ...verdict,
                  decision_card: {
                    ...verdict.decision_card,
                    resolvedOptionId,
                    resolvedLabel: resolvedLabel ?? verdict.decision_card.resolvedLabel,
                    resolvedAt: Date.now(),
                  },
                };
                return { ...m, parsedVerdictJson: JSON.stringify(updated) };
              })
            );
          }
          void refreshThreads();
          break;
        }

        case 'brief.updated': {
          const briefMd = p.briefMd as string | undefined;
          if (typeof briefMd === 'string') {
            setActiveThread((prev) =>
              prev ? { ...prev, briefMd, briefUpdatedAt: Date.now() } : prev
            );
          }
          break;
        }

        case 'thread.updated': {
          const thread = p.thread as ThreadRecord | undefined;
          if (thread) {
            setActiveThread(thread);
          }
          void refreshThreads();
          break;
        }

        case 'provider.status': {
          const health = p.health as ProviderHealth | undefined;
          if (health) {
            setProviders((prev) =>
              prev.some((h) => h.provider === health.provider)
                ? prev.map((h) => (h.provider === health.provider ? health : h))
                : [...prev, health]
            );
          }
          break;
        }

        case 'run.notice': {
          if (typeof p.message === 'string') {
            pushToast(p.message);
          }
          break;
        }

        case 'team.plan': {
          const plan = p.plan;
          const items = Array.isArray(p.workItems) ? (p.workItems as WorkItemRecord[]) : [];
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (runId && plan) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === runId ? { ...r, planJson: JSON.stringify(plan) } : r
              )
            );
          }
          if (items.length > 0) {
            setWorkItems((prev) => mergeWorkItems(prev, items));
          }
          break;
        }

        case 'team.subtask.started': {
          const workItemId = typeof p.workItemId === 'string' ? p.workItemId : undefined;
          const owner = typeof p.owner === 'string' ? (p.owner as WorkItemRecord['owner']) : undefined;
          if (workItemId) {
            setWorkItems((prev) =>
              prev.map((item) =>
                item.id === workItemId
                  ? { ...item, status: 'running', owner: owner ?? item.owner, updatedAt: Date.now() }
                  : item
              )
            );
          }
          break;
        }

        case 'team.subtask.done': {
          const workItemId = typeof p.workItemId === 'string' ? p.workItemId : undefined;
          const ok = p.ok !== false;
          const messageId = typeof p.messageId === 'string' ? p.messageId : undefined;
          if (workItemId) {
            setWorkItems((prev) =>
              prev.map((item) =>
                item.id === workItemId
                  ? {
                      ...item,
                      status: ok ? 'completed' : 'failed',
                      messageId: messageId ?? item.messageId,
                      updatedAt: Date.now(),
                    }
                  : item
              )
            );
          }
          break;
        }

        case 'team.subtask.reassigned': {
          const workItemId = typeof p.workItemId === 'string' ? p.workItemId : undefined;
          const to = typeof p.to === 'string' ? (p.to as WorkItemRecord['owner']) : undefined;
          if (workItemId) {
            setWorkItems((prev) =>
              prev.map((item) =>
                item.id === workItemId
                  ? { ...item, status: 'reassigned', owner: to ?? item.owner, updatedAt: Date.now() }
                  : item
              )
            );
          }
          break;
        }

        case 'team.review': {
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (runId && typeof p.artifactMd === 'string') {
            setRuns((prev) =>
              prev.map((r) => (r.id === runId ? { ...r, artifactMd: p.artifactMd as string } : r))
            );
          }
          break;
        }

        case 'team.converged': {
          const runId = ev.runId ?? (typeof p.runId === 'string' ? p.runId : undefined);
          if (runId && typeof p.artifactMd === 'string') {
            setRuns((prev) =>
              prev.map((r) => (r.id === runId ? { ...r, artifactMd: p.artifactMd as string } : r))
            );
          }
          break;
        }

        case 'sync_required':
          break;
      }
    },
    [activeThreadId, pushToast, refreshThreads]
  );

  // Manage active thread load + ThreadEventStream lifecycle
  useEffect(() => {
    if (streamRef.current) {
      streamRef.current.close();
      streamRef.current = null;
    }

    if (!canViewApp || !activeThreadId) {
      setActiveThread(null);
      setRuns([]);
      setRounds([]);
      setMessages([]);
      setWorkItems([]);
      setLatestSeq(0);
      return;
    }

    let cancelled = false;

    void loadThreadSnapshot(activeThreadId).then((snapshotSeq) => {
      if (cancelled) return;
      if (!canUseLiveSession) return;
      streamRef.current = new ThreadEventStream({
        threadId: activeThreadId,
        initialSeq: snapshotSeq,
        onEvent: applySseEvent,
        onSyncRequired: () => {
          void loadThreadSnapshot(activeThreadId).then((seq) => {
            streamRef.current?.updateSeq(seq);
          });
        },
        onStateChange: setConnectionState,
      });
    });

    return () => {
      cancelled = true;
      streamRef.current?.close();
      streamRef.current = null;
    };
  }, [canViewApp, canUseLiveSession, activeThreadId, loadThreadSnapshot, applySseEvent]);

  // Keep ThreadEventStream sequence synced with snapshot latestSeq
  useEffect(() => {
    if (latestSeq > 0) {
      streamRef.current?.updateSeq(latestSeq);
    }
  }, [latestSeq]);

  // Keep an open agent inspector in sync with live streamed output
  useEffect(() => {
    setFullscreenItem((prev) => {
      if (!prev || prev.kind !== 'markdown' || !prev.messageId) return prev;
      const live = messages.find((m) => m.id === prev.messageId);
      if (!live || live.content === prev.markdown) return prev;
      return { ...prev, markdown: live.content };
    });
  }, [messages]);

  // Derived active run
  const activeRun = useMemo(() => {
    let current: RunRecord | null = null;
    for (const run of runs) {
      if (!isRunActive(run.status)) continue;
      if (!current || run.startedAt >= current.startedAt) current = run;
    }
    return current;
  }, [runs]);
  activeRunRef.current = activeRun;

  useEffect(() => {
    setFullscreenItem(null);
  }, [activeThreadId]);

  useEffect(() => {
    if (activeRun) return;
    if (waitingSw) {
      waitingSw.postMessage({ type: 'SKIP_WAITING' });
      return;
    }
    if (shellUpdateAvailable && !shellReloadLockRef.current) {
      shellReloadLockRef.current = true;
      window.location.reload();
    }
  }, [activeRun, waitingSw, shellUpdateAvailable]);

  const mentionOverride = useMemo(() => {
    const parsed = parseMentions(draft);
    return parsed.mentionedAgents;
  }, [draft]);

  // Actions
  const persistThreadDefaults = useCallback(
    async (patch: {
      defaultAgents?: ProviderId[];
      defaultMode?: RunMode;
      defaultQuality?: QualityTier;
      councilConfig?: CouncilConfig;
      relayConfig?: RelayStepConfig[];
    }) => {
      if (!activeThreadId) return;
      try {
        const updated = await api.updateThread(activeThreadId, patch);
        setActiveThread(updated);
      } catch {
        // Non-fatal
      }
    },
    [activeThreadId]
  );

  const applyIntent = useCallback(
    (next: ComposerIntent) => {
      setIntent(next);
      writeStoredIntent(activeThreadId, next);
      const nextMode = intentToRunMode(next);
      if (next === 'single') {
        setSelectedAgents((prev) => {
          const picked = prev[0] ?? listReadyProviders(providers)[0] ?? 'claude';
          const only = [picked];
          void persistThreadDefaults({ defaultMode: nextMode, defaultAgents: only });
          return only;
        });
        return;
      }
      if (next === 'team') {
        const ready = listReadyProviders(providers);
        const agents = ready.length > 0 ? ready : selectedAgents;
        setSelectedAgents(agents);
        void persistThreadDefaults({ defaultMode: 'collaborate', defaultAgents: agents });
        return;
      }
      if (selectedAgents.length < 2) {
        const ready = listReadyProviders(providers);
        if (ready.length > 1) {
          setSelectedAgents(ready);
          void persistThreadDefaults({ defaultMode: nextMode, defaultAgents: ready });
          return;
        }
      }
      void persistThreadDefaults({ defaultMode: nextMode });
    },
    [activeThreadId, persistThreadDefaults, providers, selectedAgents]
  );

  const handleToggleAgent = (id: ProviderId) => {
    agentSelectionLockedRef.current = true;
    if (intent === 'single') {
      setSelectedAgents([id]);
      void persistThreadDefaults({ defaultAgents: [id], defaultMode: 'parallel' });
      return;
    }
    setSelectedAgents((prev) => {
      const exists = prev.includes(id);
      if (exists && prev.length === 1) {
        pushToast('At least 1 agent must remain selected');
        return prev;
      }
      const next = exists ? prev.filter((a) => a !== id) : [...prev, id];
      void persistThreadDefaults({ defaultAgents: next });
      return next;
    });
  };

  const handleCreateThread = async (profileId: string | null) => {
    try {
      const thread = await api.createThread({
        defaultAgents: selectedAgents,
        defaultMode: mode,
        defaultQuality: quality,
        councilConfig,
        relayConfig,
        profileId,
      });
      writeStoredIntent(thread.id, intent);
      navigateToThread(thread.id);
      await refreshThreads();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not create thread');
    }
  };

  const handleSend = async (prompt: string, attachments: AttachmentInput[]): Promise<boolean> => {
    if (authStatus?.offlineCache && !authStatus.authenticated) {
      pushToast('Read-only offline cache — reconnect to send a prompt');
      return false;
    }
    setSending(true);
    try {
      let targetThreadId = activeThreadId;
      if (!targetThreadId) {
        const created = await api.createThread({
          defaultAgents: selectedAgents,
          defaultMode: mode,
          defaultQuality: quality,
          councilConfig,
          relayConfig,
        });
        targetThreadId = created.id;
        writeStoredIntent(created.id, intent);
        navigateToThread(created.id);
        void refreshThreads();
      }

      const readyAgents = listReadyProviders(providers);
      const startInput =
        intent === 'auto'
          ? {
              prompt,
              routing: 'auto' as const,
              quality,
              attachments: attachments.length > 0 ? attachments : undefined,
            }
          : intent === 'team'
            ? {
                prompt,
                routing: 'manual' as const,
                mode: 'collaborate' as const,
                selectedAgents: readyAgents.length > 0 ? readyAgents : selectedAgents,
                quality,
                attachments: attachments.length > 0 ? attachments : undefined,
              }
            : intent === 'single'
              ? {
                  prompt,
                  routing: 'manual' as const,
                  mode: 'parallel' as const,
                  selectedAgents: [selectedAgents[0] ?? readyAgents[0] ?? 'claude'],
                  quality,
                  attachments: attachments.length > 0 ? attachments : undefined,
                }
              : {
                  prompt,
                  routing: 'manual' as const,
                  selectedAgents: mentionOverride ?? selectedAgents,
                  mode,
                  quality,
                  councilConfig: mode === 'council' ? councilConfig : undefined,
                  relayConfig: mode === 'relay' ? relayConfig : undefined,
                  attachments: attachments.length > 0 ? attachments : undefined,
                };

      const res = await api.startRun(targetThreadId, startInput, generateIdempotencyKey());

      handleDraftChange('');

      setRuns((prev) =>
        prev.some((r) => r.id === res.run.id) ? prev : [...prev, normalizeRunRecord(res.run)]
      );
      setMessages((prev) =>
        prev.some((m) => m.id === res.promptMessage.id) ? prev : [...prev, res.promptMessage]
      );
      return true;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409 && activeThreadId) {
        pushToast('Another run is already active — attaching to live stream');
        void loadThreadSnapshot(activeThreadId);
      } else if (err instanceof ApiClientError) {
        pushToast(err.actionHint ? `${err.message} — ${err.actionHint}` : err.message, {
          durationMs: 6000,
        });
      } else {
        pushToast('Failed to send prompt');
      }
      return false;
    } finally {
      setSending(false);
    }
  };

  const handleSteer = async (text: string) => {
    if (!activeRun) return;
    try {
      await api.interjectRun(activeRun.id, text);
      pushToast('Steer queued');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not queue steer');
    }
  };

  const handleStopRun = async () => {
    if (!activeRun) return;
    try {
      await api.stopRun(activeRun.id);
      pushToast('Stopping active run…');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to stop run');
    }
  };

  const handleEscalateToTeam = async (runId: string) => {
    if (escalateLockRef.current) return;
    escalateLockRef.current = true;
    setEscalatingRunId(runId);
    try {
      const res = await api.escalateToTeam(runId);
      setRuns((prev) =>
        prev.some((r) => r.id === res.run.id) ? prev : [...prev, normalizeRunRecord(res.run)]
      );
      pushToast('Escalated to the team');
    } catch (err) {
      if (err instanceof ApiClientError) {
        pushToast(err.actionHint ? `${err.message} — ${err.actionHint}` : err.message, {
          durationMs: 6000,
        });
      } else {
        pushToast(err instanceof Error ? err.message : 'Could not escalate to team');
      }
    } finally {
      escalateLockRef.current = false;
      setEscalatingRunId(null);
    }
  };

  const handleDeleteThreadWithUndo = (thread: ThreadSummary) => {
    // Remove optimistically for 5s Undo window before committing DELETE
    setThreads((prev) => prev.filter((t) => t.id !== thread.id));
    if (activeThreadId === thread.id) {
      navigateToThread(null);
    }

    const timer = window.setTimeout(() => {
      pendingDeleteTimers.current.delete(thread.id);
      void api.deleteThread(thread.id).catch(() => {
        void refreshThreads();
      });
    }, 5000);
    pendingDeleteTimers.current.set(thread.id, timer);

    pushToast(`Deleted "${thread.title || 'Untitled Thread'}"`, {
      durationMs: 5000,
      actionLabel: 'Undo',
      onAction: () => {
        const t = pendingDeleteTimers.current.get(thread.id);
        if (t !== undefined) {
          window.clearTimeout(t);
          pendingDeleteTimers.current.delete(thread.id);
          setThreads((prev) => [thread, ...prev]);
          pushToast('Thread restored');
        }
      },
    });
  };

  const handleSaveBrief = async (briefMd: string) => {
    if (!activeThreadId) return;
    setBriefSaving(true);
    try {
      const prev = activeThread?.briefMd ?? '';
      const res = await api.updateBrief(activeThreadId, briefMd);
      setPreviousBriefMd(prev);
      setActiveThread(res.thread);
      pushToast('Room Brief saved');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not save brief');
    } finally {
      setBriefSaving(false);
    }
  };

  const handleApplyBriefPatch = async (briefPatch: string) => {
    if (!activeThreadId) return;
    const prev = activeThread?.briefMd ?? '';
    const merged = prev.trim()
      ? `${prev.trim()}\n\n${briefPatch.trim()}`.slice(0, 6000)
      : briefPatch.trim().slice(0, 6000);
    try {
      const res = await api.updateBrief(activeThreadId, merged);
      setPreviousBriefMd(prev);
      setActiveThread(res.thread);
      pushToast('Applied to Room Brief', {
        durationMs: 6000,
        actionLabel: 'Undo',
        onAction: () => {
          void api.updateBrief(activeThreadId, prev).then((r) => {
            setActiveThread(r.thread);
            setPreviousBriefMd(null);
            pushToast('Brief patch undone');
          });
        },
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not apply brief patch');
    }
  };

  const handleSignOut = async () => {
    try {
      await api.logout();
    } catch {
      // Proceed to wipe local cache even if offline
    }
    await clearOfflineCache();
    clearAllDrafts();
    setDraft('');
    setSettingsOpen(false);
    setAuthStatus({ authenticated: false, offlineCache: false });
    setServingOfflineCache(false);
    setThreads([]);
    setActiveThread(null);
    setRuns([]);
    setRounds([]);
    setMessages([]);
    setWorkItems([]);
    pushToast('Signed out and wiped local cache');
  };

  if (authLoading) {
    return (
      <main className="pairing-screen">
        <div className="pairing-head">
          <img
            src="/icons/icon.svg"
            alt="AI-Collab"
            className="empty-state-logo"
            width={64}
            height={64}
          />
          <p className="option-card-desc">Connecting to AI-Collab…</p>
        </div>
      </main>
    );
  }

  if (!canViewApp) {
    return (
      <PairingView
        pairingInProgress={pairingInProgress}
        initialError={pairingError}
        accessDeniedMessage={authAccessError}
        onRetryAccess={() => {
          void checkAuthAndBootstrap();
        }}
        onPaired={() => {
          setPairingError(null);
          setAuthAccessError(null);
          void checkAuthAndBootstrap();
        }}
      />
    );
  }

  const showSwUpdateToast = Boolean((waitingSw || shellUpdateAvailable) && !activeRun);

  return (
    <div className="app-shell">
      <ThreadDrawer
        open={drawerOpen}
        threads={threads}
        activeThreadId={activeThreadId}
        profiles={profiles}
        providers={providers}
        onClose={() => setDrawerOpen(false)}
        onSelectThread={(id) => navigateToThread(id)}
        onCreateThread={(profileId) => void handleCreateThread(profileId)}
        onPinThread={(t) =>
          void api
            .updateThread(t.id, { pinned: !t.pinned })
            .then(() => refreshThreads())
            .catch(() => pushToast('Could not update pin'))
        }
        onRenameThread={(id, title) =>
          void api
            .updateThread(id, { title })
            .then((updated) => {
              if (updated.id === activeThreadId) setActiveThread(updated);
              return refreshThreads();
            })
            .catch(() => pushToast('Could not rename thread'))
        }
        onDeleteThread={handleDeleteThreadWithUndo}
        onOpenProfiles={() => setProfileSheetOpen(true)}
      />

      <div className="main-pane">
        <TopBar
          title={activeThread?.title || 'AI-Collab'}
          hasBrief={Boolean(activeThread?.briefMd?.trim())}
          connectionState={connectionState}
          onOpenDrawer={() => setDrawerOpen(true)}
          onOpenBrief={() => {
            if (!activeThreadId) {
              pushToast('Start a thread first to edit its Room Brief');
              return;
            }
            setBriefSheetOpen(true);
          }}
          onOpenPhoneQr={() => {
            setSettingsTab('devices');
            setSettingsOpen(true);
          }}
          onOpenSettings={() => {
            setSettingsTab('general');
            setSettingsOpen(true);
          }}
        />

        {/* Distinct Offline vs Mac Unreachable Banner */}
        {connectionState === 'offline' && (
          <div className="status-banner danger" role="status">
            <span>
              No internet connection{servingOfflineCache ? ' — showing cached threads' : ''}.
            </span>
          </div>
        )}
        {connectionState === 'unreachable' && (
          <div className="status-banner warning" role="status">
            <span>
              Mac unreachable (sleeping or Tailscale off)
              {servingOfflineCache || authStatus?.offlineCache ? ' — read-only offline cache' : ''}.
            </span>
            <button
              type="button"
              className="pill-btn"
              onClick={() => {
                if (authStatus?.offlineCache && !authStatus.authenticated) {
                  void checkAuthAndBootstrap();
                  return;
                }
                if (activeThreadId) void loadThreadSnapshot(activeThreadId);
                void refreshThreads();
              }}
            >
              Retry
            </button>
          </div>
        )}

        <Feed
          runs={runs}
          rounds={rounds}
          messages={messages}
          workItems={workItems}
          providers={providers}
          escalatingRunId={escalatingRunId}
          onApplyPreset={(nextIntent, nextAgents) => {
            agentSelectionLockedRef.current = true;
            applyIntent(nextIntent);
            setSelectedAgents(nextAgents);
            void persistThreadDefaults({
              defaultMode: intentToRunMode(nextIntent),
              defaultAgents: nextAgents,
            });
          }}
          onExpand={setFullscreenItem}
          onProceedRun={(runId) =>
            void api
              .proceedRun(runId)
              .then(() => pushToast('Proceeding to Round 2 with completed drafts'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not proceed early')
              )
          }
          onAddCouncilRound={(runId) =>
            void api
              .addCouncilRound(runId)
              .then(() => pushToast('Starting another council round…'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not add round')
              )
          }
          onSynthesizeRun={(runId) =>
            void api
              .synthesizeRun(runId)
              .then(() => pushToast('Running synthesis…'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not start synthesis')
              )
          }
          onPromoteToCouncil={(runId) =>
            void api
              .promoteToCouncil(runId, { councilConfig })
              .then(() => pushToast('Promoted answers into Council Round 2 critique'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not promote to council')
              )
          }
          onAddAgentToRun={(runId, agentId) =>
            void api
              .addAgentToRun(runId, agentId)
              .then(() => pushToast(`Asking ${agentId}…`))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not add agent')
              )
          }
          onEscalateToTeam={(runId) => void handleEscalateToTeam(runId)}
          onResumeRelay={(runId, action) =>
            void api
              .resumeRelay(runId, action)
              .then(() =>
                pushToast(action === 'retry' ? 'Retrying relay step…' : 'Skipping step…')
              )
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not resume relay')
              )
          }
          onRetryMessage={(msgId, viaApi) =>
            void api
              .retryMessage(msgId, viaApi ? { transportOverride: 'api' } : undefined)
              .then(() => pushToast(viaApi ? 'Retrying via API…' : 'Retrying…'))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Retry failed')
              )
          }
          onCancelAgent={(runId, agentId) =>
            void api
              .stopRun(runId, agentId)
              .then(() => pushToast(`Stopped ${agentId}`))
              .catch((err) =>
                pushToast(err instanceof Error ? err.message : 'Could not stop agent')
              )
          }
          onToggleStar={(msgId, starred) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === msgId ? { ...m, starred } : m))
            );
            void api.starMessage(msgId, starred).catch(() => {
              setMessages((prev) =>
                prev.map((m) => (m.id === msgId ? { ...m, starred: !starred } : m))
              );
            });
          }}
          onResolveDecision={async (msgId, optionId) => {
            try {
              await api.resolveDecision(msgId, optionId);
              pushToast('Decision recorded');
            } catch (err) {
              pushToast(err instanceof Error ? err.message : 'Could not resolve decision');
            }
          }}
          onApplyBrief={(patch) => void handleApplyBriefPatch(patch)}
          onToast={(msg) => pushToast(msg)}
        />

        {/* Thumb-Zone Bottom Dock */}
        <section className="bottom-dock" aria-label="Agent controls and composer">
          <div className="dock-inner">
            {showsAgentPicker(intent) && (
              <AgentPickerBar
                selectedAgents={selectedAgents}
                providers={providers}
                mentionOverride={mentionOverride}
                disabled={Boolean(activeRun)}
                singleSelect={intent === 'single'}
                onToggleAgent={handleToggleAgent}
              />
            )}

            <Composer
              threadId={activeThreadId}
              draft={draft}
              intent={intent}
              quality={quality}
              selectedAgents={mentionOverride ?? selectedAgents}
              providers={providers}
              activeRun={activeRun}
              sending={sending || Boolean(authStatus?.offlineCache && !authStatus.authenticated)}
              onDraftChange={handleDraftChange}
              onOpenModeSheet={() => setModeSheetOpen(true)}
              onSend={handleSend}
              onSteer={handleSteer}
              onStopRun={() => void handleStopRun()}
              onReconnectProvider={handleReconnectProvider}
              onToast={(msg) => pushToast(msg)}
            />
          </div>
        </section>
      </div>

      {/* Native <dialog> Modals */}
      <ModeSheet
        open={modeSheetOpen}
        intent={intent}
        quality={quality}
        selectedAgents={selectedAgents}
        providers={providers}
        councilConfig={councilConfig}
        relayConfig={relayConfig}
        onClose={() => setModeSheetOpen(false)}
        onChangeIntent={applyIntent}
        onChangeSingleAgent={(agentId) => {
          setSelectedAgents([agentId]);
          void persistThreadDefaults({ defaultAgents: [agentId], defaultMode: 'parallel' });
        }}
        onChangeQuality={(next) => {
          setQuality(next);
          void persistThreadDefaults({ defaultQuality: next });
        }}
        onChangeCouncilConfig={(next) => {
          setCouncilConfig(next);
          void persistThreadDefaults({ councilConfig: next });
        }}
        onChangeRelayConfig={(next) => {
          setRelayConfig(next);
          void persistThreadDefaults({ relayConfig: next });
        }}
      />

      <BriefSheet
        open={briefSheetOpen}
        briefMd={activeThread?.briefMd ?? ''}
        previousBriefMd={previousBriefMd}
        saving={briefSaving}
        onClose={() => setBriefSheetOpen(false)}
        onSave={handleSaveBrief}
        onUndoLastPatch={async () => {
          if (previousBriefMd === null) return;
          await handleSaveBrief(previousBriefMd);
          setPreviousBriefMd(null);
        }}
      />

      <ProfileSheet
        open={profileSheetOpen}
        profiles={profiles}
        activeThreadProfileId={activeThread?.profileId ?? null}
        activeThreadUseUserProfile={activeThread?.useUserProfile ?? true}
        onClose={() => setProfileSheetOpen(false)}
        onProfilesChanged={refreshProfiles}
        onUpdateThreadProfile={async (profileId, useUserProfile) => {
          if (!activeThreadId) return;
          const updated = await api.updateThread(activeThreadId, {
            profileId,
            useUserProfile,
          });
          setActiveThread(updated);
          pushToast('Thread profile updated');
        }}
        onToast={(msg) => pushToast(msg)}
      />

      <SettingsSheet
        open={settingsOpen}
        initialTab={settingsTab}
        activeThreadId={activeThreadId}
        providers={providers}
        themePref={themePref}
        onChangeTheme={setThemePref}
        onRefreshHealth={refreshHealth}
        onReconnectProvider={handleReconnectProvider}
        onSignOut={handleSignOut}
        onClose={() => setSettingsOpen(false)}
        onToast={(msg) => pushToast(msg)}
      />

      <FullscreenSheet
        item={fullscreenItem}
        onClose={() => setFullscreenItem(null)}
        onToast={(msg) => pushToast(msg)}
      />

      {/* Toast Stack + Deferred Service Worker Update Toast */}
      <div className="toast-stack" role="region" aria-live="polite" aria-label="Notifications">
        {showSwUpdateToast && (
          <div className="toast-item">
            <span>New version available</span>
            <button
              type="button"
              className="toast-action-btn"
              onClick={() => {
                if (waitingSw) {
                  waitingSw.postMessage({ type: 'SKIP_WAITING' });
                  return;
                }
                window.location.reload();
              }}
            >
              Reload
            </button>
          </div>
        )}
        {toasts.map((t) => (
          <div key={t.id} className="toast-item">
            <span>{t.message}</span>
            {t.actionLabel && t.onAction && (
              <button
                type="button"
                className="toast-action-btn"
                onClick={() => {
                  t.onAction?.();
                  setToasts((prev) => prev.filter((item) => item.id !== t.id));
                }}
              >
                {t.actionLabel}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// Keep unused PROVIDER_IDS import clean if needed
export { PROVIDER_IDS };
