import { useRef, useState } from 'react';
import { readExtras } from '../../../shared/run-extras.js';
import type { MessageRecord, ProviderHealth, RunRecord } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import type { WorkflowView, WorkflowViewStep } from '../../../shared/workflows.js';
import type { WorkflowAct } from '../../lib/api-workflows.js';
import { formatCount } from '../../lib/work.js';
import { describeEnd, describeGaps, describeSeats, earlierTexts, stepNow, textsOf } from '../../lib/workflows.js';
import { ChevronIcon, StopIcon } from '../Icons.js';
import type { FullscreenContent } from '../MarkdownView.js';
import { MessageCard } from '../MessageCard.js';

interface CardProps {
  providers: ProviderHealth[];
  onExpand: (item: FullscreenContent) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onToast: (msg: string) => void;
}

interface WorkflowTurnViewProps extends CardProps {
  /** Null until it is loaded. The runs are there all the same. */
  view: WorkflowView | null;
  /** Everything that worked on it, the oldest first. */
  runs: RunRecord[];
  messages: MessageRecord[];
  /** An answer is being written somewhere in this conversation. */
  busy: boolean;
  onAct: (id: string, what: WorkflowAct) => Promise<void>;
}

interface TextsProps extends CardProps {
  messages: MessageRecord[];
  /** The title of their step. */
  step?: string;
  /** Beside each other where there is room. */
  wide?: boolean;
}

function Texts({ messages, step, wide = false, providers, ...actions }: TextsProps) {
  return (
    <div className={wide && messages.length > 1 ? 'cards-stack answers-grid' : 'cards-stack'}>
      {messages.map((message) => (
        <MessageCard
          key={message.id}
          message={message}
          roleOverride={step}
          isStep={step !== undefined}
          providerHealth={providers.find(({ provider }) => provider === message.agentId)}
          {...actions}
        />
      ))}
    </div>
  );
}

const STATE_WORDS: Record<WorkflowViewStep['state'], string> = { now: 'Now', next: 'Next', done: 'Done', failed: 'Not done' };

/** One block for all parts of a workflow. */
export function WorkflowTurnView({ view, ...props }: WorkflowTurnViewProps) {
  const { runs: _runs, busy: _busy, onAct: _onAct, ...texts } = props;
  return view ? <Workflow view={view} {...props} /> : <Texts {...texts} />;
}

function Workflow({ view, runs, messages, busy, onAct, ...cards }: WorkflowTurnViewProps & { view: WorkflowView }) {
  const { id, title, state, steps, part, nextAgent } = view;
  const blockRef = useRef<HTMLElement | null>(null);
  const [sending, setSending] = useState(false);
  /** The steps whose texts are open. */
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [foldOpen, setFoldOpen] = useState<boolean | null>(null);

  const isTask = Boolean(readExtras(runs[0])?.partOf?.task);
  const isWorking = state === 'working';
  const now = stepNow(view);
  const last = steps.at(-1)!;
  // A task that ended early shows how far it came.
  const shown = state === 'gaps' ? steps.findLast((step) => textsOf(step, messages).length > 0) : last;
  const result = shown && shown.state !== 'failed' ? textsOf(shown, messages) : [];
  const before = steps.filter((step) => step !== shown).flatMap((step) => textsOf(step, messages));
  const earlier = earlierTexts(view, messages);
  const end = describeEnd(view);

  const act = (what: WorkflowAct) => {
    setSending(true);
    void onAct(id, what).finally(() => {
      setSending(false);
      // The button that was pressed is gone, and the block says what happens now.
      if (document.activeElement === document.body) blockRef.current?.focus({ preventScroll: true });
    });
  };
  const toggle = (step: number) => {
    const next = new Set(open);
    if (!next.delete(step)) next.add(step);
    setOpen(next);
  };
  /** Where it is stuck there are buttons of its own. */
  const canRepeat = (step: WorkflowViewStep) =>
    !isTask && !isWorking && step.part <= part && !(state === 'stuck' && step.part === part);

  const againButton = (step: WorkflowViewStep, words: string) => (
    <button
      type="button"
      className="btn-ghost workflow-again"
      aria-label={steps.length > 1 ? `${words}: ${step.title}` : undefined}
      disabled={sending || busy}
      onClick={() => act({ do: 'from', part: step.part })}
    >
      {words}
    </button>
  );

  const list = (
    <ol className="workflow-steps">
      {steps.map((step, i) => {
        const texts = step === shown && result.length > 0 ? [] : textsOf(step, messages);
        return (
          <li key={i} className="workflow-step">
            <StepHead step={step} messages={messages} isOpen={texts.length > 0 ? open.has(i) : null} onToggle={() => toggle(i)} />
            {texts.length > 0 && open.has(i) && <Texts messages={texts} step={step.title} {...cards} />}
            {canRepeat(step) && againButton(step, step.state === 'done' ? 'Do it again from here' : 'Go on from here')}
          </li>
        );
      })}
    </ol>
  );

  return (
    <section ref={blockRef} className="workflow-block" tabIndex={-1} aria-label={title}>
      {(steps.length > 1 || !isTask) && (
        <header className="workflow-head">
          <h3 className="workflow-title">{title}</h3>
          <span className="workflow-now" role="status">
            {isWorking ? `Step ${now} of ${steps.length}` : state === 'done' ? 'Ready' : ''}
          </span>
          {isWorking && (
            <button type="button" className="btn-secondary" disabled={sending} onClick={() => act({ do: 'stop' })}>
              <StopIcon size={13} />
              {sending ? 'Stopping…' : 'Stop'}
            </button>
          )}
        </header>
      )}

      {end && (
        <div className={state === 'stopped' ? 'workflow-end' : 'workflow-end stuck'} role={state === 'stuck' ? 'alert' : undefined}>
          <p>{end}</p>
          {state === 'stuck' && (
            <div className="workflow-buttons">
              {nextAgent && (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={sending || busy}
                  onClick={() => act({ do: 'from', part, agent: nextAgent })}
                >
                  Go on with {agentName(nextAgent)}
                </button>
              )}
              <button
                type="button"
                className={nextAgent ? 'btn-secondary' : 'btn-primary'}
                disabled={sending || busy}
                onClick={() => act({ do: 'from', part })}
              >
                Try again
              </button>
              <button type="button" className="btn-secondary" disabled={sending} onClick={() => act({ do: 'stop' })}>
                Stop here
              </button>
            </div>
          )}
        </div>
      )}

      {result.length > 0 && <Texts messages={result} step={steps.length > 1 ? shown?.title : undefined} wide {...cards} />}

      {steps.map((step, i) =>
        describeGaps(step).map((words) => (
          <p key={`${i}-${words}`} className="workflow-gap">
            {steps.length > 1 && <strong>{step.title}: </strong>}
            {words}
          </p>
        )),
      )}

      {steps.length === 1 ? (
        canRepeat(last) && againButton(last, 'Do it again')
      ) : result.length === 0 ? (
        list
      ) : (
        <details
          className="fold workflow-way"
          open={foldOpen ?? open.size > 0}
          onToggle={(e) => setFoldOpen(e.currentTarget.open)}
        >
          <summary>
            <span>How it came about: {formatCount(before.length, 'text')}</span>
            <ChevronIcon className="chevron" />
          </summary>
          {list}
        </details>
      )}

      {earlier.length > 0 && (
        <details className="fold workflow-way" open={result.length === 0 && !isWorking}>
          <summary>
            <span>{earlier.length > 1 ? `The ${earlier.length} finished texts from before` : 'The finished text from before'}</span>
            <ChevronIcon className="chevron" />
          </summary>
          <Texts messages={earlier} step={steps.length > 1 ? last.title : undefined} {...cards} />
        </details>
      )}
    </section>
  );
}

interface StepHeadProps {
  step: WorkflowViewStep;
  messages: MessageRecord[];
  /** Null while there is nothing to open. */
  isOpen: boolean | null;
  onToggle: () => void;
}

/** `Now  Read  Claude is writing · Grok is ready`. A tap opens what was written. */
function StepHead({ step, messages, isOpen, onToggle }: StepHeadProps) {
  const words = (
    <>
      <span className={`workflow-step-state ${step.state}`}>{STATE_WORDS[step.state]}</span>
      <span className="workflow-step-text">
        <span className="workflow-step-title">{step.title}</span>
        <span className="workflow-step-seats">{describeSeats(step, messages)}</span>
      </span>
    </>
  );
  if (isOpen === null) return <div className="workflow-step-head">{words}</div>;
  return (
    <button type="button" className="workflow-step-head" aria-expanded={isOpen} onClick={onToggle}>
      {words}
      <ChevronIcon className="chevron" />
    </button>
  );
}
