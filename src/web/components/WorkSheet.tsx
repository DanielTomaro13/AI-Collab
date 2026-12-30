import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeSet } from '../../shared/changes.js';
import { isBuiltIn, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import type {
  ActiveRun,
  ActiveStep,
  AgentWork,
  WorkShare,
  WorkloadDays,
  WorkloadOverview,
} from '../../shared/workload.js';
import { api } from '../lib/api.js';
import { filesPerAgent } from '../lib/changes.js';
import {
  agentKey,
  agentMeta,
  formatClock,
  listAvailableAgents,
  listReadyProviders,
} from '../lib/format.js';
import { useNow, useSheet } from '../lib/hooks.js';
import { sayMoney, sayWhereTo } from '../lib/linked.js';
import { highestWarning } from '../lib/usage.js';
import {
  capital,
  describeDoing,
  describeKinds,
  describeNext,
  describeRun,
  formatAmount,
  formatCount,
  keepUnits,
  listHelpers,
  MEASURES,
  sortRuns,
  valueOf,
  type Measure,
} from '../lib/work.js';
import { AgentMark } from './AgentMark.js';
import { SegmentedChoice } from './Choices.js';
import { BrokenPanel, ErrorBoundary } from './ErrorBoundary.js';
import { ChevronIcon, CloseIcon } from './Icons.js';
import { UsageMeter } from './UsageCard.js';
import { WorkActions } from './WorkActions.js';
import { MeasureChoice, WorkAmounts } from './WorkAmounts.js';
import { WorkDays } from './WorkDays.js';

interface WorkSheetProps {
  open: boolean;
  /** The conversation that is open behind the sheet. */
  threadId: string | null;
  /** Changes to files in the open conversation. */
  changeSets?: ChangeSet[];
  /** Changes when a step starts or ends in that conversation. */
  change: string;
  online: boolean;
  providers: ProviderHealth[];
  usage: UsageOverview | null;
  onRefreshUsage: () => Promise<void>;
  onOpenThread: (threadId: string) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

type Period = 'thread' | '1' | '7' | '30';

/** Who works on what now, who did how much, and who should do more or less. */
export function WorkSheet({ open, onClose, ...screen }: WorkSheetProps) {
  const dialogRef = useSheet(open);
  const [period, setPeriod] = useState<Period>('7');
  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog work-dialog"
      aria-labelledby="work-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="work-sheet-title" className="sheet-title">
          Who does what
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>
      <div className="sheet-body work-screen">
        {open && (
          <ErrorBoundary fallback={<BrokenPanel />}>
            <WorkScreen {...screen} period={period} onChangePeriod={setPeriod} />
          </ErrorBoundary>
        )}
      </div>
    </dialog>
  );
}

function WorkScreen({
  threadId,
  changeSets = [],
  change,
  online,
  providers,
  usage,
  period: chosen,
  onChangePeriod,
  onRefreshUsage,
  onOpenThread,
  onToast,
}: Omit<WorkSheetProps, 'open' | 'onClose'> & {
  period: Period;
  onChangePeriod: (period: Period) => void;
}) {
  const period = chosen === 'thread' && !threadId ? '7' : chosen;
  const { data, fresh, failed, loadedAt, loadedPeriod, reload, patch } = useWorkload(period, threadId, change);
  const available = listAvailableAgents(providers);
  const moneyOf = (id: ProviderId) => sayMoney(id, providers, usage);

  if (!data) {
    return failed ? (
      <div className="work-empty" role="alert">
        <p>{online ? 'Could not load who does what.' : 'No connection to your Mac right now.'}</p>
        <button type="button" className="btn-secondary" onClick={reload}>
          Try again
        </button>
      </div>
    ) : (
      <div className="work-loading" role="status">
        <span className="sr-only">Loading who does what</span>
        {Array.from({ length: 5 }, (_, i) => (
          <span key={i} aria-hidden="true" />
        ))}
      </div>
    );
  }

  const setShare = async (provider: ProviderId, share: WorkShare) => {
    const before = data.shares;
    patch({ shares: { ...before, [provider]: share } });
    try {
      patch({ shares: await api.setWorkShare(provider, share) });
    } catch {
      patch({ shares: before });
      onToast('Could not save that. Try again.');
    }
  };

  return (
    <>
      {failed && (
        <p className="notice-box work-stale" role="status">
          {online ? 'Could not refresh.' : 'No connection to your Mac.'} This is from{' '}
          {new Date(loadedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.
        </p>
      )}
      <Now
        runs={data.now}
        threadId={threadId}
        ready={listReadyProviders(providers)}
        usage={usage}
        whereTo={(id) => sayWhereTo(id, providers)}
        onOpenThread={onOpenThread}
        onToast={onToast}
        onDone={reload}
      />
      <HowMuch
        data={data}
        state={fresh ? 'fresh' : failed ? 'missing' : 'old'}
        period={period}
        loadedPeriod={loadedPeriod}
        hasThread={threadId !== null}
        changedFiles={loadedPeriod === 'thread' ? filesPerAgent(changeSets.filter((set) => set.status !== 'undone').flatMap((set) => set.files)) : []}
        available={available}
        money={moneyOf}
        onChangePeriod={onChangePeriod}
      />
      <ShareTheWork
        // For linked AIs only once the Mac keeps a wish for them.
        agents={available.filter((id) => isBuiltIn(id) || data.shares[id] !== undefined)}
        shares={data.shares}
        usage={usage}
        money={moneyOf}
        onChange={(provider, share) => void setShare(provider, share)}
        onRefresh={onRefreshUsage}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

const POLL_ACTIVE_MS = 5000;
const POLL_QUIET_MS = 30_000;

/** Loads the picture while the screen is open and seen, and again when something happens. */
function useWorkload(period: Period, threadId: string | null, change: string) {
  const scope = period === 'thread' ? `thread:${threadId}` : period;
  const [loaded, setLoaded] = useState<{
    scope: string;
    period: Period;
    at: number;
    data: WorkloadOverview;
  }>();
  const [failed, setFailed] = useState(false);
  const newest = useRef(0);

  const reload = useCallback(() => {
    newest.current += 1;
    const request = newest.current;
    const days = Number(period) as WorkloadDays;
    api
      .getWorkload(period === 'thread' && threadId ? { threadId } : { days })
      .then((data) => {
        if (request !== newest.current) return;
        setLoaded({ scope, period, at: Date.now(), data });
        setFailed(false);
      })
      .catch(() => {
        if (request === newest.current) setFailed(true);
      });
  }, [period, threadId, scope]);

  useEffect(() => {
    reload();
    return () => {
      newest.current += 1;
    };
  }, [reload]);

  const seenChange = useRef(change);
  useEffect(() => {
    if (seenChange.current === change) return;
    const timer = window.setTimeout(() => {
      seenChange.current = change;
      reload();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [change, reload]);

  const active = (loaded?.data.now.length ?? 0) > 0;
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') reload();
    };
    const timer = window.setInterval(refresh, active ? POLL_ACTIVE_MS : POLL_QUIET_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [active, reload]);

  return {
    data: loaded?.data,
    loadedAt: loaded?.at ?? 0,
    /** False while the figures on screen still belong to the period that was chosen before. */
    fresh: loaded?.scope === scope,
    loadedPeriod: loaded?.period ?? period,
    failed,
    reload,
    patch: (change: Partial<WorkloadOverview>) =>
      setLoaded((prev) => prev && { ...prev, data: { ...prev.data, ...change } }),
  };
}

// ---------------------------------------------------------------------------
// Now
// ---------------------------------------------------------------------------

interface NowProps {
  runs: ActiveRun[];
  threadId: string | null;
  ready: ProviderId[];
  usage: UsageOverview | null;
  whereTo: (id: ProviderId) => string | null;
  onOpenThread: (threadId: string) => void;
  onToast: (msg: string) => void;
  onDone: () => void;
}

function Now({ runs: unsorted, threadId, ...rest }: NowProps) {
  const runs = sortRuns(unsorted);
  const now = useNow(runs.length > 0);
  const active = runs.flatMap((run) => run.steps).filter((step) => step.state !== 'waiting');
  const working = active.filter((step) => step.state === 'working' && !step.waitsForYes);
  const agents = new Set(working.map((step) => step.agentId)).size;
  return (
    <section className="work-part work-now" aria-labelledby="work-now">
      <h3 id="work-now" className="work-part-title">
        Now
        {agents > 0 && (
          <span className="team-status-pill streaming">{formatCount(agents, 'agent')} working</span>
        )}
      </h3>
      {runs.length === 0 && <p className="work-empty">Nobody is working right now.</p>}
      {runs.map((run) => (
        <RunNow
          key={run.runId}
          run={run}
          here={run.threadId === threadId}
          now={now}
          active={active}
          {...rest}
        />
      ))}
    </section>
  );
}

function RunNow({
  run,
  here,
  now,
  active,
  ready,
  usage,
  whereTo,
  onOpenThread,
  onToast,
  onDone,
}: Omit<NowProps, 'runs' | 'threadId'> & {
  run: ActiveRun;
  here: boolean;
  now: number;
  /** What agents work on in any conversation, or wait for a free place with. */
  active: ActiveStep[];
}) {
  const { mode, needsYou } = describeRun(run);
  const title = run.threadTitle.trim() || 'New conversation';
  return (
    <article className="work-run" aria-label={title}>
      <button type="button" className="work-run-open" onClick={() => onOpenThread(run.threadId)}>
        <span className="work-run-text">
          <span className="option-card-title">{title}</span>
          <span className="option-card-desc">
            {mode}
            {here && ', in this conversation'} · {formatClock(Math.max(0, now - run.startedAt))}
          </span>
        </span>
        <ChevronIcon size={16} className="work-row-open" />
      </button>
      {needsYou && (
        <div className="work-needs-you">
          <span>{needsYou}</span>
          <button type="button" className="btn-primary" onClick={() => onOpenThread(run.threadId)}>
            Go there
          </button>
        </div>
      )}
      {run.steps.length === 0 && !needsYou && <p className="option-card-desc">Getting ready</p>}
      {run.steps.length > 0 && (
        <ul className="work-run-steps">
          {run.steps.map((step, i) => (
            <li key={step.workItemId ?? step.messageId ?? `next-${i}`} data-agent={agentKey(step.agentId)}>
              <StepNow
                step={step}
                run={run}
                now={now}
                helpers={listHelpers({ ready, except: step.agentId, active, usage, whereTo })}
                onToast={onToast}
                onDone={onDone}
              />
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function StepNow({
  step,
  run,
  now,
  helpers,
  onToast,
  onDone,
}: Pick<NowProps, 'onToast' | 'onDone'> & {
  step: ActiveStep;
  run: ActiveRun;
  now: number;
  helpers: ReturnType<typeof listHelpers>;
}) {
  const working = step.state === 'working' && !step.waitsForYes;
  return (
    <>
      <AgentMark agentId={step.agentId} size={24} />
      <span className="work-run-text">
        <span className="agent-name-tag">{agentName(step.agentId)}</span>
        <span className="team-agent-row-step">
          {step.state === 'waiting' ? describeNext(step) : describeDoing(step, run.mode)}
        </span>
      </span>
      {working && step.startedAt !== null ? (
        <span className="work-run-clock">
          <span className="work-live-dot" aria-hidden="true" />
          {formatClock(Math.max(0, now - step.startedAt - (step.waitedMs ?? 0)))}
        </span>
      ) : (
        <span className="team-status-pill">Waiting</span>
      )}
      <WorkActions
        runId={run.runId}
        agentId={step.agentId}
        // While the plan waits, its card is the place to choose who does what.
        part={
          step.workItemId && run.status !== 'waiting_steer'
            ? { id: step.workItemId, title: step.title ?? 'this part' }
            : null
        }
        state={step.state}
        messageId={step.messageId}
        helpers={helpers}
        onToast={onToast}
        onDone={onDone}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// How much
// ---------------------------------------------------------------------------

const PERIOD_WORDS: Record<Period, string> = {
  thread: 'in this conversation',
  '1': 'today',
  '7': 'in the last 7 days',
  '30': 'in the last 30 days',
};

function HowMuch({
  data,
  state,
  period,
  loadedPeriod,
  hasThread,
  changedFiles,
  available,
  money,
  onChangePeriod,
}: {
  data: WorkloadOverview;
  /** `old` figures are still those of the period before, `missing` ones could not be loaded. */
  state: 'fresh' | 'old' | 'missing';
  period: Period;
  loadedPeriod: Period;
  hasThread: boolean;
  /** Only known for the open conversation. */
  changedFiles: ReturnType<typeof filesPerAgent>;
  available: ProviderId[];
  /** What a linked AI has cost. */
  money: (id: ProviderId) => string | null;
  onChangePeriod: (period: Period) => void;
}) {
  const [measure, setMeasure] = useState<Measure>('time');
  // An agent that is switched off still shows up when it did something.
  const shown = data.agents.filter(
    (a) => available.includes(a.agentId) || a.steps > 0 || a.workingMs > 0,
  );
  const nothing = shown.every((a) => a.steps === 0 && a.workingMs === 0);
  return (
    <section className="work-part work-much" aria-labelledby="work-much">
      <h3 id="work-much" className="work-part-title">
        How much
      </h3>
      <SegmentedChoice<Period>
        label="Which time"
        options={[
          ...(hasThread ? [{ value: 'thread' as const, label: 'This chat' }] : []),
          { value: '1', label: 'Today' },
          { value: '7', label: '7 days' },
          { value: '30', label: '30 days' },
        ]}
        value={period}
        onChange={onChangePeriod}
      />
      <div
        className={state === 'old' ? 'work-figures old' : 'work-figures'}
        aria-busy={state === 'old'}
      >
        {state === 'missing' ? (
          <p className="work-empty">These figures could not be loaded.</p>
        ) : nothing ? (
          <p className="work-empty">Nobody did anything {PERIOD_WORDS[loadedPeriod]}.</p>
        ) : (
          <>
            <MeasureChoice value={measure} onChange={setMeasure} />
            <WorkAmounts
              amounts={shown}
              measure={measure}
              describe={(work) => {
                const files = changedFiles.find((entry) => entry.agent === work.agentId)?.files ?? 0;
                return describeWorkOf(work, measure, files, money(work.agentId));
              }}
            />
            {data.days.length > 1 && <WorkDays key={data.days.length} days={data.days} />}
          </>
        )}
      </div>
    </section>
  );
}

/** What the bar does not say: the other measures, what did not work, and the kinds of work. */
function describeWorkOf(work: AgentWork, measure: Measure, changedFiles: number, money: string | null): string | null {
  if (work.steps === 0 && work.workingMs === 0) return money;
  const others = MEASURES.filter((m) => m !== measure).map((m) => formatAmount(valueOf(work, m), m));
  if (changedFiles > 0) others.push(`${formatCount(changedFiles, 'file')} changed`);
  if (work.failed > 0) others.push(`${work.failed} did not finish`);
  if (money) others.push(money);
  const kinds = keepUnits(describeKinds(work));
  return others.join(' · ') + (kinds ? `\n${capital(kinds)}` : '');
}

// ---------------------------------------------------------------------------
// Who should do more or less
// ---------------------------------------------------------------------------

const SHARE_OPTIONS: ReadonlyArray<{ value: WorkShare; label: string }> = [
  { value: 'less', label: 'Less' },
  { value: 'normal', label: 'Normal' },
  { value: 'more', label: 'More' },
];

function ShareTheWork({
  agents,
  shares,
  usage,
  money,
  onChange,
  onRefresh,
}: {
  agents: ProviderId[];
  shares: WorkloadOverview['shares'];
  usage: UsageOverview | null;
  money: (id: ProviderId) => string | null;
  onChange: (provider: ProviderId, share: WorkShare) => void;
  onRefresh: () => Promise<void>;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const canRefresh = usage?.providers.some((p) => p.canRefresh && agents.includes(p.provider));
  return (
    <section className="work-part work-shares" aria-labelledby="work-shares">
      <div className="settings-row">
        <h3 id="work-shares" className="work-part-title">
          Who should do more or less
        </h3>
        {canRefresh && (
          <button
            type="button"
            className="pill-btn"
            disabled={refreshing}
            aria-label="Refresh subscription use"
            onClick={() => {
              setRefreshing(true);
              void onRefresh().finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </div>
      <p className="option-card-desc">
        Guides Auto and team plans. Agents you pick yourself always take part.
      </p>
      <ul className="work-share-list">
        {agents.map((id) => {
          const { name } = agentMeta(id);
          const entry = usage?.providers.find((p) => p.provider === id);
          const nearlyFull = highestWarning(usage, id) !== null;
          return (
            <li key={id}>
              <span className="work-share-head">
                <AgentMark agentId={id} />
                <span className="agent-name-tag">{name}</span>
              </span>
              {entry?.windows.map((window) => (
                <UsageMeter key={window.key} name={name} window={window} />
              ))}
              {(!entry || entry.windows.length === 0) && (
                <span className="option-card-desc">
                  {money(id) ?? entry?.note ?? 'How full its subscription is shows here after its next answer.'}
                </span>
              )}
              {nearlyFull && shares[id] !== 'less' && (
                <span className="option-card-desc">
                  A limit is nearly used up. With “Less” it lasts longer.
                </span>
              )}
              <SegmentedChoice
                label={`How much work ${name} gets`}
                options={SHARE_OPTIONS}
                value={shares[id] ?? 'normal'}
                onChange={(share) => onChange(id, share)}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
