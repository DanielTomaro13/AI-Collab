import { useEffect, useId, useRef, useState } from 'react';
import type { AccessOverview } from '../../../shared/access.js';
import type { OwnerProof, TaskYes } from '../../../shared/connections.js';
import type { LibraryEntry } from '../../../shared/library.js';
import { SCHEDULE_LIMITS, type ScheduledTask, type ScheduleView } from '../../../shared/schedules.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { agentName, nameAgents } from '../../../shared/wording.js';
import { ApiClientError, generateIdempotencyKey } from '../../lib/api.js';
import { schedulesApi, type DoNow } from '../../lib/api-schedules.js';
import { joinNames, listAvailableAgents } from '../../lib/format.js';
import { inPicker, mentionsHere } from '../../lib/linked.js';
import {
  barredAgents,
  canAnyone,
  ceilingOf,
  draftProblem,
  MAX_TITLE,
  missingNeed,
  newerWords,
  newTask,
  sayBarred,
  whenProblem,
  onlyLinked,
  whoeverHasRoom,
  withLinkedDoers,
} from '../../lib/schedule-draft.js';
import { sayFirst, sayState, sayWhatWillHappen, usefulChoices, zoneHere } from '../../lib/schedule-words.js';
import { connectionsOfTask, isSameYes, whyNotForTask, withConnections } from '../../lib/task-connections.js';
import type { ConnectionsState } from '../../lib/use-connections.js';
import { wordsOf } from '../../lib/use-task-acts.js';
import { sayNotFinished, sayYes } from '../../lib/yes.js';
import { AgentMark } from '../AgentMark.js';
import { SegmentedChoice, SwitchRow } from '../Choices.js';
import { ConfirmButton } from '../ConfirmButton.js';
import { GlobeIcon } from '../Icons.js';
import { WithCode } from '../WithCode.js';
import type { EditedSchedule } from './ScheduleSheet.js';
import { ConnectionChoice } from './ConnectionChoice.js';
import { NewerWords } from './NewerWords.js';
import { TaskHistory } from './TaskHistory.js';
import { TaskYesStep } from './TaskYesStep.js';
import { WhenFields } from './WhenFields.js';
import { ZoneHint } from './ZoneHint.js';

interface ScheduleFormProps extends EditedSchedule {
  entries: LibraryEntry[];
  access: AccessOverview | null;
  providers: ProviderHealth[];
  services: ConnectionsState | null;
  onOpenThread: (threadId: string) => void;
  /** Opens the page of an AI, or the list of all of them. */
  onOpenAis: (id?: ProviderId) => void;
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

/** What was tapped: it comes at its times from now on, or it is done once. */
type Going = 'on' | 'try';

/** The Mac asked for a yes, and what is waiting for it. */
interface Asking {
  going: Going;
  yes: TaskYes;
  /** Why the last yes did not count. */
  problem: string | null;
}

/** Everything the owner decides about a task, what follows from it, and what became of it so far. */
export function ScheduleForm(props: ScheduleFormProps) {
  const { entry, question, hasFiles, chosen = [], connections: wereOn = [], typed, entries, access, providers, services, onOpenThread, onOpenAis, onSaved, onClose } = props;
  const { onTyped, onSwitchedOn, onToast } = props;
  const fieldId = useId();
  const [saved, setSaved] = useState<ScheduleView | null>(props.task ?? null);
  const [id, setId] = useState(() => props.task?.id ?? generateIdempotencyKey());
  const [draft, setDraft] = useState<ScheduledTask>(() => typed ?? props.task?.task ?? newTask({ entry, question }, zoneHere(), mentionsHere(providers)));
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const goRef = useRef<HTMLButtonElement | null>(null);
  const scrolled = useRef(0);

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

  const connected = services?.overview ?? null;
  /** The question of a conversation keeps its connections, as far as a task can use them. Each takes a yes all the same. */
  const wanted = useRef(typed || props.task ? [] : wereOn);
  useEffect(() => {
    if (!connected || wanted.current.length === 0) return;
    const ids = wanted.current.filter((one) => connected.connections.some((it) => it.id === one && whyNotForTask(it) === null));
    wanted.current = [];
    if (ids.length > 0) setDraft((before) => withConnections(before, [...(before.connections ?? []), ...ids]));
  }, [connected]);

  /** The form keeps its place while the question before the yes stands there. */
  const isAsking = asking !== null;
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !isAsking) {
      if (bodyRef.current) bodyRef.current.scrollTop = scrolled.current;
      goRef.current?.focus({ preventScroll: true });
    }
    wasAsking.current = isAsking;
  }, [isAsking]);

  const state = saved?.state ?? 'off';
  const fromId = entry?.item.id ?? props.task?.fromId;
  const original = entries.find(({ item }) => item.kind === 'schedule' && item.id === fromId);
  const newer = saved && newerWords(saved.task, original);
  const barred = barredAgents(providers);
  const agents = draft.who.length > 0 ? draft.who : providers.length > 0 ? whoeverHasRoom(providers) : listAvailableAgents(providers);
  const inConnections = connected && connectionsOfTask(draft, connected, agents, saved?.task.connections);
  const isLoaded = access !== null && (!draft.connections || connected !== null);
  /** By now it can be known here what stands behind a refusal, and what helps. */
  const refused = problem && (inConnections?.problem ?? problem);
  const told = withLinkedDoers(draft, providers);
  const missing = missingNeed(told) ?? (isLoaded ? (inConnections?.problem ?? null) : 'Waiting for your Mac…');
  const nobodySearches = access !== null && !canAnyone('web', told, access, barred);
  /** Whoever could do it as soon as the owner allows it. */
  const couldSearch = access?.agents.find(({ provider, supported, limit }) => agents.includes(provider) && supported.web && !limit.web);
  const wrong = draftProblem(draft);
  const neverComes = whenProblem(draft.rule, draft.zone);

  /** What another device has done meanwhile is told, and what was typed here is not lost. */
  const failed = async (err: unknown) => {
    setAsking(null);
    // What a connection may do can have changed on the Mac.
    if (draft.connections) void services?.refresh();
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
  /** Null: it was not saved, and the screen says why or asks for the yes. */
  const save = async (going: Going, proof?: OwnerProof): Promise<ScheduleView | null> => {
    const title = draft.title.trim();
    const on = going === 'on' || state === 'on';
    try {
      const view = await schedulesApi.save(id, {
        task: { ...draft, title, question: draft.question.trim() },
        on,
        ...(on || !draft.connections ? {} : { tryIt: true }),
        ...(proof ? { proof } : {}),
        ...(access ? { ceiling: ceilingOf(draft, access) } : {}),
        ...(saved ? { basedOn: saved.updatedAt } : {}),
        ...(fromId && !saved ? { from: fromId } : {}),
      });
      show(view);
      setAsking(null);
      onSaved();
      return view;
    } catch (err) {
      const yes = err instanceof ApiClientError && err.problem === 'needs_yes' ? err.needsYes : undefined;
      if (yes) askFor(going, yes, proof ? wordsOf(err) : null);
      // Another try is one tap away once the Mac can be reached.
      else if (asking && err instanceof ApiClientError && err.status === 0) setAsking({ ...asking, problem: wordsOf(err) });
      else await failed(err);
      return null;
    }
  };
  const askFor = (going: Going, yes: TaskYes, problem: string | null) => {
    if (!asking && bodyRef.current) scrolled.current = bodyRef.current.scrollTop;
    const isOther = asking !== null && !isSameYes(asking.yes, yes);
    setAsking({ going, yes, problem: isOther ? 'What it may do there has changed meanwhile. Look at it again.' : problem });
    if (!credentialId && yes.challenge) void services?.refresh();
  };
  const credentialId = connected?.yesKey?.credentialId ?? null;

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
  const go = async (going: Going, proof?: OwnerProof) => {
    // With a connection the Mac knows whether there was a yes to it.
    const isSaved = going === 'try' && !isChanged && (state === 'on' || !draft.connections);
    const view = isSaved ? saved : await save(going, proof);
    if (going === 'try') await run(now?.act?.how ?? {}, view);
    else if (view) onSwitchedOn(state === 'on' ? 'Saved' : sayFirst(view));
  };
  /** Signing has to begin in the tap itself. */
  const sayYesToIt = async ({ going, yes }: Asking) => {
    if (!yes.challenge || !credentialId) return;
    const say = (words: string) => setAsking({ going, yes, problem: words });
    setSaving(true);
    try {
      const proof = await sayYes(yes.challenge, credentialId);
      if (proof) await go(going, proof);
      else say(sayNotFinished(`nothing was ${going === 'on' ? 'switched on' : 'done'}`));
    } catch {
      say('That did not work. Try again.');
    } finally {
      setSaving(false);
    }
  };
  /** Now there is something for this device to sign. */
  const setUp = async (code: string): Promise<string | null> => {
    const why = services ? await services.setUp(code) : 'Could not set that up. Try again.';
    if (!why && asking) void act(() => go(asking.going));
    return why;
  };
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

  const goLabel = state === 'on' ? 'Save' : state === 'paused' ? 'Go on' : 'Switch it on';
  const tryLabel = state === 'off' ? 'Try it once' : (now?.act?.label ?? 'Do it now');
  return (
    <>
      {asking && services && (
        <TaskYesStep
          title={draft.title.trim()}
          yes={asking.yes}
          label={`Yes, ${lowerFirst(asking.going !== 'on' ? tryLabel : goLabel === 'Save' ? 'Save it' : goLabel)}`}
          isTry={asking.going === 'try' && state !== 'on'}
          problem={asking.problem}
          saving={saving}
          credentialId={credentialId}
          onSetUp={setUp}
          onBack={() => setAsking(null)}
          onYes={() => void sayYesToIt(asking)}
        />
      )}
      <div ref={bodyRef} className="sheet-body" inert={saving} hidden={isAsking}>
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
        {nobodySearches && onlyLinked(told) && (
          <div className="schedule-hint">
            <span>{nameAgents(told.who)} cannot search the web.</span>
          </div>
        )}
        {nobodySearches && !onlyLinked(told) && (
          <div className="schedule-hint">
            <span>No agent may search the web.</span>
            <button type="button" className="btn-ghost" onClick={() => onOpenAis(couldSearch?.provider)}>
              Allow it under Your AIs
            </button>
          </div>
        )}

        <Folder id={`${fieldId}-folder`} task={draft} access={access} onChange={(projectId) => change({ projectId })} />
        {inConnections && <ConnectionChoice {...inConnections} onChange={(ids) => change({ connections: withConnections(draft, ids).connections })} />}
        <Who task={draft} providers={providers} barred={barred} onChange={(who) => change({ who })} />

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
          {(neverComes ? [neverComes] : sayWhatWillHappen(told, access, Date.now(), connected)).map((line) => (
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

      <div className="sheet-footer" hidden={isAsking}>
        {(refused ?? missing) && (
          <p className="attachment-warning team-problem" role={refused ? 'alert' : 'status'}>
            <WithCode text={refused ?? missing ?? ''} />
          </p>
        )}
        <button type="button" className="btn-secondary" disabled={saving || missing !== null} onClick={() => void act(() => go('try'))}>
          {tryLabel}
        </button>
        <button
          ref={goRef}
          type="button"
          className="btn-primary"
          disabled={saving || missing !== null}
          onClick={() => void act(() => go('on'))}
        >
          {saving ? 'One moment…' : goLabel}
        </button>
      </div>
    </>
  );
}

const lowerFirst = (words: string): string => `${words.charAt(0).toLowerCase()}${words.slice(1)}`;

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
          ? 'No folders yet. They are added on your Mac, and “Your AIs” says how.'
          : 'It may read the files in it, and never change them.'}
      </span>
    </div>
  );
}

interface WhoProps {
  task: ScheduledTask;
  providers: ProviderHealth[];
  /** Who cannot do scheduled tasks. */
  barred: ProviderId[];
  onChange: (who: ProviderId[]) => void;
}

function Who({ task: { who }, providers, barred, onChange }: WhoProps) {
  const agents = inPicker(who, providers);
  const isNobody = who.length === 0 && providers.length > 0 && whoeverHasRoom(providers).length === 0;
  // With one agent there is nothing to choose.
  if (agents.length < 2 && who.length === 0 && barred.length === 0 && !isNobody) return null;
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
              disabled={barred.includes(agent) && !isOn}
              onClick={() => onChange(isOn ? who.filter((one) => one !== agent) : [...who, agent])}
            >
              <AgentMark agentId={agent} size={18} />
              <bdi>{agentName(agent)}</bdi>
            </button>
          );
        })}
      </div>
      {isNobody && (
        <span className="option-card-desc">Nobody does this by itself. Choose who does it.</span>
      )}
      {sayBarred(providers).map((words) => (
        <span key={words} className="option-card-desc">
          {words}
        </span>
      ))}
    </div>
  );
}
