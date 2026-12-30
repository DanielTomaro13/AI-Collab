import { useId } from 'react';
import { LIBRARY_LIMITS } from '../../../shared/library.js';
import { PROVIDER_IDS, type ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { castWorkflow, type Who, type WorkflowStep } from '../../../shared/workflows.js';
import { joinNames } from '../../lib/format.js';
import { describeWay, emptyStep, removeStep, stepName } from '../../lib/library.js';
import { SegmentedChoice } from '../Choices.js';
import { PlusIcon, TrashIcon } from '../Icons.js';

interface StepCardsProps {
  steps: WorkflowStep[];
  /** The agents that can answer now, best first. */
  ready: ProviderId[];
  /** Linked AIs, which only do a step that names them. */
  linked: ProviderId[];
  onChange: (steps: WorkflowStep[]) => void;
}

const COUNTS = [1, 2, 3, 4].map((count) => ({ value: String(count), label: String(count) }));

const whoKey = (who: Who): string => (typeof who === 'string' ? who : JSON.stringify(who));

/** Who can do a step that comes after these. */
function whoOptions(before: WorkflowStep[], now: Who, linked: ProviderId[]): { who: Who; label: string }[] {
  const titleOf = (n: number) => `“${stepName(before[n - 1] ?? { title: '' }, n)}”`;
  const options: { who: Who; label: string }[] = [
    { who: 'any', label: 'Anyone' },
    ...before.map((_, i) => ({ who: { not: [i + 1] }, label: `A different agent than for ${titleOf(i + 1)}` })),
    ...before.map((_, i) => ({ who: { same: i + 1 }, label: `The same agent as for ${titleOf(i + 1)}` })),
    ...[...PROVIDER_IDS, ...linked].map((id) => ({ who: id, label: agentName(id) })),
  ];
  if (options.some(({ who }) => whoKey(who) === whoKey(now)) || now === 'any') return options;
  // A linked AI that is off or was removed.
  if (typeof now === 'string') return [...options, { who: now, label: agentName(now) }];
  const others = 'not' in now ? now.not : [now.same];
  return [...options, { who: now, label: `A different agent than for ${joinNames(others.map(titleOf))}` }];
}

const READS = 'What else does it read, besides the conversation?';

/** What a step reads: only the message of the user, or also what came out of steps before it. */
function ReadsChoice({ step, before, onChange }: { step: WorkflowStep; before: WorkflowStep[]; onChange: (reads: WorkflowStep['reads']) => void }) {
  const reads = step.reads === 'conversation' ? [] : step.reads;
  const toggle = (number: number) => {
    const next = reads.includes(number) ? reads.filter((n) => n !== number) : [...reads, number].sort((a, b) => a - b);
    onChange(next.length > 0 ? next : 'conversation');
  };
  return (
    <div className="step-reads" role="group" aria-label={READS}>
      <button
        type="button"
        className={reads.length === 0 ? 'pill-btn active' : 'pill-btn'}
        aria-pressed={reads.length === 0}
        onClick={() => onChange('conversation')}
      >
        Nothing else
      </button>
      {before.map((one, i) => (
        <button
          key={i}
          type="button"
          className={reads.includes(i + 1) ? 'pill-btn active' : 'pill-btn'}
          aria-pressed={reads.includes(i + 1)}
          onClick={() => toggle(i + 1)}
        >
          {stepName(one, i + 1)}
        </button>
      ))}
    </div>
  );
}

function StepCard({ steps, number, linked, onChange }: Pick<StepCardsProps, 'steps' | 'linked' | 'onChange'> & { number: number }) {
  const id = useId();
  const step = steps[number - 1]!;
  const before = steps.slice(0, number - 1);
  const isLast = number === steps.length;
  const options = whoOptions(before, step.who, linked);
  const change = (patch: Partial<WorkflowStep>) => onChange(steps.map((one) => (one === step ? { ...one, ...patch } : one)));
  return (
    <li className="step-card">
      <div className="step-card-head">
        <h3>
          Step {number} of {steps.length}
        </h3>
        {steps.length > 1 && (
          <button type="button" className="icon-btn" aria-label={`Remove step ${number}`} onClick={() => onChange(removeStep(steps, number))}>
            <TrashIcon size={18} />
          </button>
        )}
      </div>
      <div className="field-group">
        <label htmlFor={`${id}-title`} className="field-label">
          Its name
        </label>
        <input
          id={`${id}-title`}
          type="text"
          className="field-input"
          maxLength={LIBRARY_LIMITS.title}
          value={step.title}
          onChange={(e) => change({ title: e.target.value })}
        />
      </div>
      <div className="field-group">
        <label htmlFor={`${id}-text`} className="field-label">
          What happens in this step?
        </label>
        <textarea
          id={`${id}-text`}
          rows={4}
          className="library-words"
          value={step.text}
          onChange={(e) => change({ text: e.target.value })}
        />
        {isLast && <span className="option-card-desc">You read this one. Say that it should write the finished thing.</span>}
      </div>
      <div className="field-group">
        <label htmlFor={`${id}-who`} className="field-label">
          Who does it
        </label>
        <select
          id={`${id}-who`}
          className="field-input"
          value={whoKey(step.who)}
          onChange={(e) => change({ who: options.find(({ who }) => whoKey(who) === e.target.value)!.who })}
        >
          {options.map(({ who, label }) => (
            <option key={whoKey(who)} value={whoKey(who)}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="field-group">
        <span className="field-label">How many agents, each on its own</span>
        <SegmentedChoice
          label={`How many agents do step ${number}, each on its own`}
          options={[...COUNTS, { value: 'all', label: 'All' }]}
          value={String(step.agents)}
          onChange={(count) => change({ agents: count === 'all' ? 'all' : Number(count) })}
        />
      </div>
      {before.length > 0 && (
        <div className="field-group">
          <span className="field-label">{READS}</span>
          <ReadsChoice step={step} before={before} onChange={(reads) => change({ reads })} />
        </div>
      )}
    </li>
  );
}

/** The steps of a workflow, one card each. */
export function StepCards({ steps, ready, linked, onChange }: StepCardsProps) {
  const named = linked.filter((id) => !ready.includes(id) && steps.some(({ who }) => who === id));
  return (
    <>
      <ol className="step-cards">
        {steps.map((_, i) => (
          <StepCard key={i} steps={steps} number={i + 1} linked={linked} onChange={onChange} />
        ))}
      </ol>
      {steps.length < LIBRARY_LIMITS.steps && (
        <button type="button" className="btn-secondary" onClick={() => onChange([...steps, emptyStep(steps.length + 1)])}>
          <PlusIcon />
          Add a step
        </button>
      )}
      <p className="step-way" role="status">
        {describeWay(steps, castWorkflow(steps, [...ready, ...named]))}
      </p>
    </>
  );
}
