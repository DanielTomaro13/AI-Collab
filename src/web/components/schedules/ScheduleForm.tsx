import { useEffect, useId, useRef, useState } from 'react';
import type { AccessOverview } from '../../../shared/access.js';
import type { LibraryEntry } from '../../../shared/library.js';
import { SCHEDULE_LIMITS, type ScheduledTask, type ScheduleView } from '../../../shared/schedules.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { ApiClientError, generateIdempotencyKey } from '../../lib/api.js';
import { schedulesApi, type DoNow } from '../../lib/api-schedules.js';
import { joinNames, listAvailableAgents } from '../../lib/format.js';
import {
  canAnyone,
  ceilingOf,
  draftProblem,
  MAX_TITLE,
  missingNeed,
  newerWords,
  newTask,
  paidAgents,
  whenProblem,
} from '../../lib/schedule-draft.js';
import { sayFirst, sayState, sayWhatWillHappen, usefulChoices, zoneHere } from '../../lib/schedule-words.js';
import { wordsOf } from '../../lib/use-task-acts.js';
import { AgentMark } from '../AgentMark.js';
import { SegmentedChoice, SwitchRow } from '../Choices.js';
import { ConfirmButton } from '../ConfirmButton.js';
import { GlobeIcon } from '../Icons.js';
import type { EditedSchedule } from './ScheduleSheet.js';
import { NewerWords } from './NewerWords.js';
import { TaskHistory } from './TaskHistory.js';
import { WhenFields } from './WhenFields.js';
import { ZoneHint } from './ZoneHint.js';

interface ScheduleFormProps extends EditedSchedule {
  entries: LibraryEntry[];
  access: AccessOverview | null;
  providers: ProviderHealth[];
  onOpenThread: (threadId: string) => void;
  onOpenSettings: () => void;
  /** Something is stored now that was not before. */
  onSaved: () => void;
  onClose: () => void;
  /** What would be lost if the sheet was closed now, or null. */
  onTyped: (typed: ScheduledTask | null) => void;
  onSwitchedOn: (sentence: string) => void;
  onToast: (msg: string) => void;
}

const TELL: ReadonlyArray<{ value: ScheduledTask['tell']; label: string }> = [
  { value: 'always', label: 'Every time' },
  { value: 'news', label: 'Only when there is something new' },
];

/** Everything the owner decides about a task, what follows from it, and what became of it so far. */
export function ScheduleForm(props: ScheduleFormProps) {
  const { entry, question, hasFiles, chosen = [], typed, entries, access, providers, onOpenThread, onOpenSettings, onSaved, onClose } = props;
  const { onTyped, onSwitchedOn, onToast } = props;
  const fieldId = useId();
  const [saved, setSaved] = useState<ScheduleView | null>(props.task ?? null);
  const [id, setId] = useState(() => props.task?.id ?? generateIdempotencyKey());
  const [draft, setDraft] = useState<ScheduledTask>(() => typed ?? props.task?.task ?? newTask({ entry, question }, zoneHere()));
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const change = (patch: Partial<ScheduledTask>) => {
    const next = { ...draft, ...patch };
    setProblem(null);
    setDraft(next);
    onTyped(next);
  };
  const show = (view: ScheduleView) => {
    setSaved(view);
    setDraft(view.task);
    onTyped(null);
  };

  useEffect(() => {
    if (typed) onTyped(typed);
  }, []);

  const state = saved?.state ?? 'off';
  const fromId = entry?.item.id ?? props.task?.fromId;
  const original = entries.find(({ item }) => item.kind === 'schedule' && item.id === fromId);
  const newer = saved && newerWords(saved.task, original);
  const paid = paidAgents(providers).filter((agent) => listAvailableAgents(providers).includes(agent));
  const missing = missingNeed(draft) ?? (access ? null : 'Waiting for your Mac…');
  const nobodySearches = access !== null && !canAnyone('web', draft, access, paid);
  const wrong = draftProblem(draft);
  const neverComes = whenProblem(draft.rule, draft.zone);

  /** What another device has done meanwhile is told, and what was typed here is not lost. */
  const failed = async (err: unknown) => {
    const code = err instanceof ApiClientError ? err.problem : undefined;
    if (code === 'gone') {
      setSaved(null);
      setId(generateIdempotencyKey());
      setProblem('This task was deleted on another device. Switch it on to keep it.');
      return;
    }
    const other = code === 'changed_elsewhere' ? await askAgain() : undefined;
    if (other && isChanged) {
      setSaved(other);
      setProblem('This was changed on another device a moment ago. Save again to keep yours, or close this to keep the other one.');
      return;
    }
    if (other) show(other);
    setProblem(wordsOf(err));
  };
  const askAgain = async () => {
    const now = await schedulesApi.overview().catch(() => null);
    return now?.tasks.find((task) => task.id === id);
  };

  const isChanged = !saved || JSON.stringify(draft) !== JSON.stringify(saved.task);
  const save = async (on: boolean): Promise<ScheduleView | null> => {
    const title = draft.title.trim();
    try {
      const view = await schedulesApi.save(id, {
        task: { ...draft, title, question: draft.question.trim() },
        on,
        ...(access ? { ceiling: ceilingOf(draft, access) } : {}),
        ...(saved ? { basedOn: saved.updatedAt } : {}),
        ...(fromId && !saved ? { from: fromId } : {}),
      });
      show(view);
      onSaved();
      return view;
    } catch (err) {
      await failed(err);
      return null;
    }
  };

  const run = async (how: Omit<DoNow, 'id'>, view: ScheduleView | null) => {
    if (!view) return;
    try {
      const { threadId } = await schedulesApi.doNow(id, { id: generateIdempotencyKey(), ...how });
      onSaved();
      if (threadId) onOpenThread(threadId);
    } catch (err) {
      await failed(err);
    }
  };

  /** Nothing is typed or tapped while the Mac answers, so nothing gets lost and nothing is done twice. */
  const act = async (what: () => Promise<void>, needsAll = true) => {
    if (needsAll && wrong) {
      setProblem(wrong.words);
      bodyRef.current?.querySelector<HTMLElement>(`[data-field="${wrong.field}"] input, [data-field="${wrong.field}"] textarea`)?.focus();
      return;
    }
    setSaving(true);
    await what();
    setSaving(false);
  };

  const now = saved && sayState(saved);
  const tryIt = () => act(async () => run(now?.act?.how ?? {}, isChanged ? await save(state === 'on') : saved));
  const switchOn = () =>
    act(async () => {
      const view = await save(true);
      if (view) onSwitchedOn(state === 'on' ? 'Saved' : sayFirst(view));
    });
  const pause = () => act(async () => void (saved && (await switchOff(saved))), false);
  const switchOff = async (view: ScheduleView) => {
    try {
      const now = await schedulesApi.save(id, { task: view.task, on: false, basedOn: view.updatedAt });
      setSaved(now);
      onSaved();
    } catch (err) {
      await failed(err);
    }
  };
  const takeBack = (wish: string) =>
    act(async () => {
      try {
        setSaved(await schedulesApi.wish(id, { remove: wish }));
        onSaved();
      } catch (err) {
        await failed(err);
      }
    }, false);
  const remove = () =>
    act(async () => {
      try {
        await schedulesApi.remove(id);
        onTyped(null);
        onSaved();
        onToast(`Deleted “${saved?.task.title}”. Its conversation stays.`);
        onClose();
      } catch (err) {
        setProblem(wordsOf(err));
      }
    }, false);

  return (
    <>
      <div ref={bodyRef} className="sheet-body" inert={saving}>
        {saved && now ? (
          <div className={now.isProblem ? 'schedule-now is-problem' : 'schedule-now'}>
            <p role="status">{now.words}</p>
            {state === 'on' && (
              <button type="button" className="btn-secondary" onClick={() => void pause()}>
                Pause
              </button>
            )}
          </div>
        ) : (
          entry && <p className="schedule-card">{entry.item.card}</p>
        )}
        {newer && <NewerWords newer={newer} taken={!newerWords(draft, original)} onTake={() => change(newer)} />}

        {(!entry || saved) && (
          <div className="field-group" data-field="title">
            <label htmlFor={`${fieldId}-title`} className="field-label">
              Name
            </label>
            <input
              id={`${fieldId}-title`}
              type="text"
              className="field-input"
              maxLength={MAX_TITLE}
              value={draft.title}
              onChange={(e) => change({ title: e.target.value })}
            />
          </div>
        )}

        <div className="field-group" data-field="question">
          <label htmlFor={`${fieldId}-question`} className="field-label">
            {draft.ask}
          </label>
          <textarea
            id={`${fieldId}-question`}
            className="schedule-question"
            rows={3}
            maxLength={SCHEDULE_LIMITS.question}
            placeholder={entry?.item.example ? `For example: ${entry.item.example}` : undefined}
            value={draft.question}
            onChange={(e) => change({ question: e.target.value })}
          />
          {hasFiles && <span className="option-card-desc">Only the words come along, not the pictures or files.</span>}
          {chosen.length > 0 && (
            <span className="option-card-desc">
              {joinNames(chosen.map((name) => `“${name}”`))} {chosen.length > 1 ? 'do' : 'does'} not come along. Write here what counts each time.
            </span>
          )}
        </div>

        <div data-field="when">
          <WhenFields rule={draft.rule} onChange={(rule) => change({ rule })} />
        </div>
        <ZoneHint at={draft.rule.at} zone={draft.zone} onUseHere={() => change({ zone: zoneHere() })} />

        <SwitchRow
          title="Web search"
          hint={draft.needs.includes('web') ? 'Needed to find news.' : 'It may look things up.'}
          icon={<GlobeIcon size={20} />}
          checked={draft.web}
          disabled={nobodySearches && !draft.web}
          onChange={(web) => change({ web })}
        />
        {nobodySearches && (
          <div className="schedule-hint">
            <span>No agent may search the web.</span>
            <button type="button" className="btn-ghost" onClick={onOpenSettings}>
              Allow it in Settings
            </button>
          </div>
        )}

        <Folder id={`${fieldId}-folder`} task={draft} access={access} onChange={(projectId) => change({ projectId })} />
        <Who task={draft} agents={listAvailableAgents(providers)} paid={paid} onChange={(who) => change({ who })} />

        <div className="field-group">
          <span className="field-label">Tell me</span>
          <SegmentedChoice label="Tell me" options={TELL} value={draft.tell} onChange={(tell) => change({ tell })} />
        </div>

        <div className="field-group">
          <label htmlFor={`${fieldId}-useful`} className="field-label">
            If your Mac sleeps then
          </label>
          <select
            id={`${fieldId}-useful`}
            className="field-input"
            value={draft.usefulMinutes}
            onChange={(e) => change({ usefulMinutes: Number(e.target.value) })}
          >
            {usefulChoices(draft).map(({ minutes, label }) => (
              <option key={minutes} value={minutes}>
                {label}
              </option>
            ))}
          </select>
        </div>

        {saved && saved.wishes.length > 0 && (
          <section className="field-group" aria-label="Your wishes">
            <h3 className="field-label">From now on</h3>
            <ul className="schedule-wishes">
              {saved.wishes.map((wish) => (
                <li key={wish}>
                  <span>{wish}</span>
                  <button type="button" className="btn-ghost" aria-label={`Take back: ${wish}`} onClick={() => void takeBack(wish)}>
                    Take back
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="schedule-box" aria-label="What will happen">
          <h3 className="field-label">What will happen</h3>
          {(neverComes ? [neverComes] : sayWhatWillHappen(draft, access)).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </section>

        {saved && <TaskHistory view={saved} onOpen={onOpenThread} />}
        {saved && (
          <ConfirmButton
            className="btn-ghost danger schedule-delete"
            label="Delete this task"
            confirmLabel="Tap again to delete it"
            onConfirm={() => void remove()}
          />
        )}
      </div>

      <div className="sheet-footer">
        {(problem ?? missing) && (
          <p className="attachment-warning team-problem" role={problem ? 'alert' : 'status'}>
            {problem ?? missing}
          </p>
        )}
        <button type="button" className="btn-secondary" disabled={saving || missing !== null} onClick={() => void tryIt()}>
          {state === 'off' ? 'Try it once' : (now?.act?.label ?? 'Do it now')}
        </button>
        <button type="button" className="btn-primary" disabled={saving || missing !== null} onClick={() => void switchOn()}>
          {saving ? 'One moment…' : state === 'on' ? 'Save' : state === 'paused' ? 'Go on' : 'Switch it on'}
        </button>
      </div>
    </>
  );
}

interface FolderProps {
  id: string;
  task: ScheduledTask;
  access: AccessOverview | null;
  onChange: (projectId: string | null) => void;
}

function Folder({ id, task: { projectId, needs }, access, onChange }: FolderProps) {
  const projects = access?.projects ?? [];
  const isGone = projectId !== null && !projects.some((project) => project.id === projectId);
  const isNeeded = needs.includes('folder');
  if (projects.length === 0 && !isGone && !isNeeded) return null;
  return (
    <div className="field-group">
      <label htmlFor={id} className="field-label">
        Folder
      </label>
      <select id={id} className="field-input" value={projectId ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">None</option>
        {projects.map((project) => (
          <option key={project.id} value={project.id} disabled={!project.available}>
            {project.name}
          </option>
        ))}
        {isGone && access && <option value={projectId}>Not there any more</option>}
      </select>
      <span className="option-card-desc">
        {isNeeded && projects.length === 0
          ? 'No folders yet. They are added on your Mac, and Settings says how.'
          : 'It may read the files in it, and never change them.'}
      </span>
    </div>
  );
}

interface WhoProps {
  task: ScheduledTask;
  agents: ProviderId[];
  paid: ProviderId[];
  onChange: (who: ProviderId[]) => void;
}

function Who({ task: { who }, agents, paid, onChange }: WhoProps) {
  // With one agent there is nothing to choose.
  if (agents.length < 2 && who.length === 0 && paid.length === 0) return null;
  const names = joinNames(paid.map((agent) => agentName(agent)));
  return (
    <div className="field-group">
      <span className="field-label">Who</span>
      <div className="schedule-who" role="group" aria-label="Who">
        <button type="button" className={who.length === 0 ? 'pill-btn active' : 'pill-btn'} aria-pressed={who.length === 0} onClick={() => onChange([])}>
          Whoever has room
        </button>
        {agents.map((agent) => {
          const isOn = who.includes(agent);
          return (
            <button
              key={agent}
              type="button"
              className={isOn ? 'pill-btn active' : 'pill-btn'}
              aria-pressed={isOn}
              disabled={paid.includes(agent) && !isOn}
              onClick={() => onChange(isOn ? who.filter((one) => one !== agent) : [...who, agent])}
            >
              <AgentMark agentId={agent} size={18} />
              {agentName(agent)}
            </button>
          );
        })}
      </div>
      {names && (
        <span className="option-card-desc">
          {names} {paid.length === 1 ? 'uses' : 'use'} the paid API here. Scheduled tasks only use your plans.
        </span>
      )}
    </div>
  );
}
