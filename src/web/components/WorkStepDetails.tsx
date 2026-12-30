import { useContext, useMemo, useState } from 'react';
import type { MessageRecord, ProviderId, RunRecord, WorkItemRecord } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import { gotPlace, waitedMs } from '../../shared/workload.js';
import { isRunActive } from '../lib/format.js';
import { useNow } from '../lib/hooks.js';
import { plainDetail, visibleText } from '../lib/readable.js';
import {
  barLabel,
  buildRunSteps,
  describeDoing,
  describeLength,
  describeWork,
  findOngoing,
  formatCount,
  formatSpan,
  goesOn,
  listHelpers,
  type StepRef,
  type WorkStep,
} from '../lib/work.js';
import { AgentMark } from './AgentMark.js';
import { UsedList } from './AnswerExtras.js';
import { ToolCallsHere } from './connections/UsedCalls.js';
import { MarkdownView } from './MarkdownView.js';
import { WorkActions } from './WorkActions.js';

interface WorkStepDetailsProps {
  step: StepRef;
  runs: RunRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  /** Agents that could take a part over. */
  ready: ProviderId[];
  usage: UsageOverview | null;
  whereTo?: (id: ProviderId) => string | null;
  onToast: (msg: string) => void;
}

const STATE_WORDS: Record<WorkStep['state'], { text: string; pill: string }> = {
  queued: { text: 'Waiting', pill: '' },
  working: { text: 'Working', pill: 'streaming' },
  done: { text: 'Done', pill: 'done' },
  failed: { text: 'Failed', pill: 'error' },
  stopped: { text: 'Stopped', pill: 'error' },
};

/** What an agent did in one step of a run: when, how long, how much, and the text itself. */
export function WorkStepDetails({
  step: { runId, agentId, messageId },
  runs,
  messages,
  workItems,
  ready,
  usage,
  whereTo,
  onToast,
}: WorkStepDetailsProps) {
  const run = runs.find((r) => r.id === runId);
  const steps = useMemo(
    () => (run ? buildRunSteps(run, messages.filter((m) => m.runId === runId), workItems) : []),
    [run, runId, messages, workItems],
  );
  const own = steps.filter((s) => s.agentId === agentId);
  const active = run !== undefined && isRunActive(run.status);
  const waiting = active
    ? workItems.filter(
        (item) =>
          item.runId === runId &&
          item.owner === agentId &&
          (item.status === 'pending' || item.status === 'reassigned'),
      )
    : [];

  /** Without a choice: what it does now, then what it does next, then what it did last. */
  const usual = findOngoing(own)?.id ?? waiting[0]?.id ?? own.at(-1)?.id;
  const [chosen, setChosen] = useState(messageId ?? usual ?? null);
  const step =
    own.find((s) => s.id === chosen) ??
    // The part that was waited for has started.
    own.filter((s) => s.workItemId !== null && s.workItemId === chosen).at(-1);
  const part = step ? undefined : waiting.find((item) => item.id === chosen);
  const now = useNow(step !== undefined && goesOn(step));

  if (!run || (!step && !part)) {
    return (
      <p className="option-card-desc">
        {agentName(agentId)} has not started yet. What it writes will be here.
      </p>
    );
  }

  const helpers = listHelpers({ ready, except: agentId, active: steps, usage, whereTo });
  const item = workItems.find((w) => w.id === (step?.workItemId ?? part?.id));
  const choices = [
    ...own.map((s) => ({ id: s.id, label: barLabel(s, run.mode), title: s.title })),
    ...waiting.map((w) => ({ id: w.id, label: 'Next', title: w.title })),
  ];

  return (
    <div className="work-step">
      {choices.length > 1 && (
        <div className="agent-tabs" role="group" aria-label={`What ${agentName(agentId)} did`}>
          {choices.map((choice, i) => {
            const current = choice.id === (step?.id ?? part?.id);
            return (
              <button
                key={choice.id}
                type="button"
                className={current ? 'agent-tab-btn active' : 'agent-tab-btn'}
                aria-pressed={current}
                onClick={() => setChosen(choice.id)}
              >
                {i + 1}. {choice.label}
                {choice.title && choice.title !== choice.label && (
                  <span className="work-tab-title">{choice.title}</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <header className="work-step-head">
        <AgentMark agentId={agentId} />
        <h3 className="card-heading">
          {!step
            ? `Next: “${part!.title}”`
            : goesOn(step)
              ? describeDoing(step, run.mode)
              : describeWork([step], run.mode, steps)}
        </h3>
        <span className={`team-status-pill ${step ? STATE_WORDS[step.state].pill : ''}`}>
          {step ? STATE_WORDS[step.state].text : 'Waiting'}
        </span>
      </header>

      {step && <Facts step={step} now={now} />}
      {step && <UsedList messageId={step.id} activity={step.message.activity} />}
      {active && (!step || goesOn(step)) && (
        <WorkActions
          key={chosen}
          runId={runId}
          agentId={agentId}
          part={item ? { id: item.id, title: item.title } : null}
          state={step?.state === 'queued' ? 'queued' : step ? 'working' : 'waiting'}
          messageId={step?.id}
          words={step?.words}
          helpers={helpers}
          onToast={onToast}
        />
      )}

      {step?.state === 'failed' && (
        <p className="attachment-warning">{plainDetail(step.message.errorDetail) ?? 'This did not work.'}</p>
      )}
      <div className="fullscreen-markdown">
        {step && step.words > 0 ? (
          <MarkdownView content={visibleText(step.message)} onToast={onToast} />
        ) : (
          <p className="option-card-desc">
            {step && !goesOn(step)
              ? 'Nothing was written.'
              : step?.state === 'queued'
                ? 'Only a few agents work at the same time. This one starts as soon as another is done.'
                : 'Nothing written yet. The text appears here as soon as there is some.'}
          </p>
        )}
      </div>
    </div>
  );
}

function Facts({ step, now }: { step: WorkStep; now: number }) {
  const { inputTokens, outputTokens, queuedAt, gotPlaceAt } = step.message;
  const calls = useContext(ToolCallsHere).filter(({ messageId }) => messageId === step.id);
  const waitedForYes = waitedMs(calls, now);
  const facts: Array<[string, string]> = [
    [step.state === 'queued' ? 'Waiting' : 'When', describeWhen(step)],
    [goesOn(step) ? 'So far' : 'Took', describeLength(step, now)],
  ];
  if (waitedForYes >= 1000) facts.push(['Waited for your yes', formatSpan(waitedForYes)]);
  if (step.state !== 'queued') facts.push(['Wrote', formatCount(step.words, 'word')]);
  if (queuedAt && gotPlaceAt) facts.push(['Waited before', formatSpan(gotPlaceAt - queuedAt)]);
  if (inputTokens || outputTokens) {
    const count = (tokens: number | null) => (tokens ?? 0).toLocaleString('en-US');
    facts.push(['Tokens', `${count(inputTokens)} read, ${count(outputTokens)} written`]);
  }
  return (
    <dl className="work-facts">
      {facts.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function describeWhen(step: WorkStep): string {
  const start = new Date(step.start);
  const time = (ms: number) =>
    new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const day =
    start.toDateString() === new Date().toDateString()
      ? ''
      : `${start.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, `;
  if (goesOn(step)) return `since ${day}${time(step.start)}`;
  if (!gotPlace(step.message)) return `${day}${time(step.start)}`;
  return `${day}${time(step.start)}${step.end === null ? '' : ` to ${time(step.end)}`}`;
}
