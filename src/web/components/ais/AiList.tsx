import { useContext, useState, type ReactNode } from 'react';
import { isBuiltIn, type LinkedId, type ProviderId } from '../../../shared/types.js';
import { countThings } from '../../../shared/memory.js';
import { agentName } from '../../../shared/wording.js';
import { aiLine, aiState, atWorkOn, fullestLimit, limitWords, listAis } from '../../lib/ais.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { isHigh, toPercent } from '../../lib/usage.js';
import type { useWorkload } from '../../lib/use-workload.js';
import { WorkspaceHere } from '../../lib/use-workspaces.js';
import { formatCount } from '../../lib/work.js';
import { AgentMark } from '../AgentMark.js';
import { ChevronIcon, WarningIcon } from '../Icons.js';
import { GiveThemOne, TheirComputer } from '../machines/GiveThemOne.js';
import { AddAnAi } from './AddAnAi.js';
import { MAC_IS_AWAY } from './AiPage.js';
import { CheckAgain } from './AiState.js';
import type { AisSheetProps } from './AisSheet.js';
import { ProjectFolders } from './ProjectFolders.js';
import { WaitingCount } from './WaitingCount.js';

interface AiListProps extends Omit<AisSheetProps, 'sheet'> {
  week: ReturnType<typeof useWorkload>;
  onShowAi: (id: ProviderId) => void;
  onShowMemory: () => void;
  onShowMachines: () => void;
}

/** The first page of "Your AIs": how each of them is, what they all know, and the folders. */
export function AiList({ week, onShowAi, onShowMemory, onShowMachines, ...app }: AiListProps) {
  const { providers, usage, online } = app;
  const { overview } = useContext(WorkspaceHere);
  const ids = listAis(providers, usage);
  const noneYet = providers.length > 0 && ids.length === 0;
  // A linked AI and a paid API cannot use a workspace, so nobody who has only these is told of it.
  const couldUseOne = providers.some(({ provider, transport }) => isBuiltIn(provider) && ids.includes(provider) && transport !== 'api');
  const isOff = (id: ProviderId): id is LinkedId => providers.find(({ provider }) => provider === id)?.linked?.state === 'off';
  return (
    <>
      {!online && (
        <p className="notice-box" role="status">
          {MAC_IS_AWAY}
        </p>
      )}
      <section className="settings-card" aria-label="Your AIs">
        {noneYet && <p className="ai-none">No AI is set up yet. You do it once, on your Mac.</p>}
        <ul className="plain-list ai-rows">
          {ids.map((id) => (
            <li key={id}>
              {online ? (
                <AiRow
                  agent={id}
                  state={aiState(id, providers, atWorkOn(week, id))}
                  limit={fullestLimit(usage, id)}
                  line={aiLine(id, providers, usage)}
                  onOpen={onShowAi}
                />
              ) : (
                <AiRow agent={id} state={null} limit={null} line={null} onOpen={onShowAi} />
              )}
              {online && isOff(id) && <SwitchOn agent={id} onSwitch={app.onSwitchLinked} />}
            </li>
          ))}
        </ul>
        {online && (
          <div className="settings-row ai-check">
            <CheckAgain onCheckAgain={app.onCheckAgain} onToast={app.onToast} />
          </div>
        )}
      </section>
      {online && noneYet && <AddAnAi providers={providers} isFirst />}
      <WhatTheyKnow {...app} onShowMemory={onShowMemory} />
      {online && overview && <TheirComputer overview={overview} onOpen={onShowMachines} />}
      {online && <ProjectFolders access={app.access} failed={app.accessFailed} onRetry={app.onReloadAccess} />}
      {online && !noneYet && <AddAnAi providers={providers} isFirst={false} />}
      {online && couldUseOne && overview && !overview.setup && !overview.isElsewhere && <GiveThemOne />}
    </>
  );
}

/** Beside one that the owner switched off, so that it is back without going to its page first. */
function SwitchOn({ agent, onSwitch }: { agent: LinkedId; onSwitch: AiListProps['onSwitchLinked'] }) {
  const [saving, setSaving] = useState(false);
  return (
    <button
      type="button"
      className="pill-btn"
      aria-label={`Switch on ${agentName(agent)}`}
      disabled={saving}
      onClick={() => {
        setSaving(true);
        void onSwitch(agent, true).finally(() => setSaving(false));
      }}
    >
      Switch on
    </button>
  );
}

function AiRow({
  agent,
  state,
  limit,
  line,
  onOpen,
}: {
  agent: ProviderId;
  state: ReturnType<typeof aiState>;
  limit: ReturnType<typeof fullestLimit>;
  line: string | null;
  onOpen: (id: ProviderId) => void;
}) {
  const name = agentName(agent);
  const words = limit ? limitWords(limit) : line;
  const high = limit !== null && isHigh(limit);
  return (
    <button
      type="button"
      className="ai-row"
      aria-label={[name, state?.words, words?.replace(/\.$/, '')].filter(Boolean).join('. ') + (state || words ? '.' : '')}
      onClick={() => onOpen(agent)}
    >
      <AgentMark agentId={agent} size={28} />
      <span className="ai-row-text">
        <span className="ai-row-head">
          <span className="option-card-title">{name}</span>
          {state && <span className={`ai-state ${state.tone}`}>{state.words}</span>}
        </span>
        {limit ? (
          <span className={high ? 'usage-meter ai-row-limit high' : 'usage-meter ai-row-limit'}>
            <progress className="usage-bar" value={toPercent(limit.utilization!)} max={100} />
            <span className="usage-meter-value">
              {high && <WarningIcon size={13} />}
              {words}
            </span>
          </span>
        ) : (
          line && <span className="option-card-desc">{line}</span>
        )}
      </span>
      <ChevronIcon size={18} className="ai-row-go" />
    </button>
  );
}

function WhatTheyKnow({
  profiles,
  online,
  onOpenNotes,
  onShowMemory,
}: Pick<AiListProps, 'profiles' | 'online' | 'onOpenNotes' | 'onShowMemory'>) {
  const { view, loaded } = useContext(MemoryHere);
  const known = online ? profiles : null;
  const aboutYou = firstLine(known?.find(({ kind }) => kind === 'user_default')?.contentMd);
  const projects = known?.filter(({ kind }) => kind === 'project').length ?? 0;
  const waiting = view.waiting.length;
  return (
    <section className="settings-card" aria-label="What they all know">
      <h3 className="card-heading">What they all know</h3>
      <ul className="plain-list ai-rows">
        <KnownRow title="About you" onOpen={() => onOpenNotes('user_default')}>
          {known &&
            (aboutYou ? <span className="ai-row-line">{aboutYou}</span> : 'Nothing yet. A few words about you help every answer.')}
        </KnownRow>
        <KnownRow title="Remembered" waiting={waiting} onOpen={onShowMemory}>
          {loaded && (view.lines.length > 0 ? countThings(view.lines.length) : 'Nothing yet.')}
        </KnownRow>
        <KnownRow title="Your projects" onOpen={() => onOpenNotes('project')}>
          {known && (projects > 0 ? formatCount(projects, 'note') : 'No notes yet.')}
        </KnownRow>
      </ul>
    </section>
  );
}

/** How a text begins, without the signs that make a heading or a list of it. */
const firstLine = (text = ''): string | null =>
  text
    .split('\n')
    .map((line) => line.replace(/^[\s#>*-]+/, '').trim())
    .find((line) => line !== '') ?? null;

function KnownRow({ title, waiting = 0, onOpen, children }: { title: string; waiting?: number; onOpen: () => void; children: ReactNode }) {
  return (
    <li>
      <button type="button" className="ai-row" onClick={onOpen}>
        <span className="ai-row-text">
          <span className="option-card-title">{title}</span>
          {children && <span className="option-card-desc">{children}</span>}
        </span>
        <WaitingCount count={waiting} />
        <ChevronIcon size={18} className="ai-row-go" />
      </button>
    </li>
  );
}
