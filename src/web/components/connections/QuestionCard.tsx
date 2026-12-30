import { useEffect, useId, useLayoutEffect, useRef, useState, type DependencyList } from 'react';
import type { AnswerResult, ToolCallView } from '../../../shared/connections.js';
import { formatMoment } from '../../../shared/wording.js';
import { isWaitingCall, kindOf, outcomeOf, titleOf, warningsOf } from '../../lib/tool-calls.js';
import { proofProblem } from '../../lib/use-connections.js';
import type { AnswerCall, CallAnswer } from '../../lib/use-tool-calls.js';
import { sayNotFinished, whyNoYes } from '../../lib/yes.js';
import { AGENT_META } from '../../lib/format.js';
import { ApiClientError } from '../../lib/api.js';
import { AgentMark } from '../AgentMark.js';
import { SecondTap } from '../SecondTap.js';

interface QuestionCardProps {
  /** Every step of this turn in a connection, the oldest first. */
  calls: ToolCallView[];
  /** False while nothing can be answered. */
  online: boolean;
  onAnswer: AnswerCall;
  /** Opens the place where this device is set up to say yes. */
  onSetUp?: () => void;
}

/** A tap that was meant for what stood here before must not allow anything. */
const TOO_SOON_MS = 600;
const WHY_CHARS = 300;
/** Closer to the end of a text than this counts as being there. */
const NEAR_END_PX = 8;
const LOOK_AGAIN_MS = 300;

/**
 * Under an answer that waits: what the agent wants to do, for the owner to allow or refuse. A question that ended keeps
 * its place and its height until the owner leaves the conversation, so that no button moves under a finger. So does one
 * that is asked once more, although it is the last one for the Mac then.
 */
export function QuestionCard({ calls, online, onAnswer, onSetUp }: QuestionCardProps) {
  const asked = useRef(new Map<string, Pick<QuestionProps, 'question' | 'warnings'> & { askedAt: number }>());
  for (const call of calls.filter(isWaitingCall)) {
    const { id, askedAt, question } = call;
    const before = asked.current.get(id);
    // What it signs is new now and then. The lines above its buttons stay as they were, until the same step is asked about anew.
    const warnings = before?.askedAt === askedAt ? before.warnings : warningsOf(call, calls);
    asked.current.set(id, { askedAt, question, warnings });
  }
  return [...asked.current].map(([id, { askedAt, ...asIs }]) => {
    const call = calls.find((one) => one.id === id);
    if (!call) return null;
    return <Question key={`${call.id} ${askedAt}`} call={call} {...asIs} online={online} onAnswer={onAnswer} onSetUp={onSetUp} />;
  });
}

interface QuestionProps extends Omit<QuestionCardProps, 'calls'> {
  call: ToolCallView;
  /** As it was asked. Afterwards the Mac does not say it with the call any more. */
  question: ToolCallView['question'];
  warnings: string[];
}

type Asking = 'always' | 'why' | null;

function Question({ call, question, warnings, online, onAnswer, onSetUp }: QuestionProps) {
  const id = useId();
  const cardRef = useRef<HTMLElement | null>(null);
  const [unread, setUnread] = useState<ReadonlySet<number>>(new Set());
  const [isEarly, setIsEarly] = useState(true);
  const [asking, setAsking] = useState<Asking>(null);
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState<CallAnswer['say'] | null>(null);
  const [mine, setMine] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const whyRef = useInSight(asking === 'why');

  /** Yes and No are on screen, or would be if the question were still open. */
  const hasButtons = online && asking === null;
  useLayoutEffect(() => {
    if (!hasButtons) return;
    const timer = window.setTimeout(() => setIsEarly(false), TOO_SOON_MS);
    return () => {
      window.clearTimeout(timer);
      setIsEarly(true);
    };
  }, [hasButtons]);

  const agent = AGENT_META[call.agent].name;
  const waits = isWaitingCall(call);
  const args = question?.args ?? [];
  const cannot = whyNoYes() ?? (question?.challenges ? null : 'not_set_up');
  const { endRef, actRef, isSeen } = useSeenToEnd(waits && !isEarly, unread, question?.digest);
  const isRead = unread.size === 0 && isSeen;
  // The line stays, so that the buttons below it do not move while a finger is on its way to them.
  const hadUnread = useRef(false);
  hadUnread.current ||= !isRead;
  const canAllow = online && !busy && !isEarly && isRead;

  const give = (answer: CallAnswer) => {
    setAsking(null);
    setBusy(answer.say);
    setProblem(null);
    void onAnswer(call, answer)
      .then((result) => {
        if (result === 'taken') setMine(true);
        else setProblem(wordsFor(result, answer.say, agent));
      })
      .catch((err: unknown) => setProblem(err instanceof ApiClientError ? err.message : 'That did not work. Try again.'))
      .finally(() => {
        setBusy(null);
        // The button that was pressed may be gone, and the card says what happened.
        if (document.activeElement === document.body) cardRef.current?.focus({ preventScroll: true });
      });
  };
  const leave = () => {
    setAsking(null);
    cardRef.current?.focus({ preventScroll: true });
  };

  const outcome = waits ? null : outcomeOf(call, mine);
  const deadline = call.untilAt !== undefined && (
    <p className="option-card-desc">
      Without your answer by {formatMoment(call.untilAt)}, {agent} goes on without it.
    </p>
  );
  const answers = !online ? (
    <p className="option-card-desc">You can answer when your Mac can be reached.</p>
  ) : asking === 'always' ? (
    <SecondTap question="Always in this conversation?" yes="Yes, always here" onNo={leave} onYes={() => give({ say: 'always' })}>
      {call.looks
        ? `${agent} and the others may then use ${call.title} in this conversation without asking.`
        : `${agent} and the others may then use ${call.title} in this conversation with any content and any recipient, without asking.`}
    </SecondTap>
  ) : asking === 'why' ? (
    <form
      ref={whyRef}
      className="question-why"
      onSubmit={(e) => {
        e.preventDefault();
        give({ say: 'no', why });
      }}
    >
      <label htmlFor={`${id}-why`} className="field-label">
        Tell {agent} why, or what to do instead
      </label>
      <input
        id={`${id}-why`}
        className="field-input"
        value={why}
        maxLength={WHY_CHARS}
        autoComplete="off"
        autoFocus
        onChange={(e) => setWhy(e.target.value)}
      />
      <div className="question-buttons">
        <button type="button" className="btn-secondary" onClick={leave}>
          Back
        </button>
        <button type="submit" className="btn-primary">
          Send my no
        </button>
      </div>
    </form>
  ) : (
    <>
      {cannot && <CannotSayYes why={cannot} onSetUp={onSetUp} />}
      <div ref={actRef} className="question-act">
        {problem && (
          <p className="question-problem" role="alert">
            {problem}
          </p>
        )}
        {!cannot && hadUnread.current && (
          <p id={`${id}-unread`} className={isRead ? 'question-unread is-read' : 'question-unread'}>
            {isRead
              ? 'You have seen all of it.'
              : unread.size > 0
                ? 'To allow it, read the long text to its end first.'
                : 'To allow it, scroll down and look at all of it first.'}
          </p>
        )}
        <div className="question-buttons">
          {!cannot && (
            <button
              type="button"
              className="btn-primary"
              disabled={!canAllow}
              aria-describedby={isRead ? undefined : `${id}-unread`}
              onClick={() => give({ say: 'once' })}
            >
              {busy === 'once' ? 'Waiting for you…' : 'Allow once'}
            </button>
          )}
          <button type="button" className="question-no" disabled={busy !== null} onClick={() => give({ say: 'no' })}>
            No
          </button>
        </div>
      </div>
      <div className="question-more">
        {!cannot && !question?.isFree && (
          <button type="button" className="btn-ghost" disabled={!canAllow} onClick={() => setAsking('always')}>
            Always in this conversation
          </button>
        )}
        <button type="button" className="btn-ghost" disabled={busy !== null} onClick={() => setAsking('why')}>
          No, and say why
        </button>
      </div>
      {question?.isFree && <p className="option-card-desc">Otherwise {call.title} runs without asking in this conversation.</p>}
      {deadline}
    </>
  );

  return (
    <section
      ref={cardRef}
      id={`question-${call.id}`}
      tabIndex={-1}
      className={waits ? 'question-card waiting' : 'question-card'}
      aria-labelledby={`${id}-title ${id}-tool`}
    >
      <header className="question-head">
        <AgentMark agentId={call.agent} size={28} />
        <h3 id={`${id}-title`}>{titleOf(call)}</h3>
      </header>
      <p id={`${id}-tool`} className="question-tool">
        <bdi>{call.title}</bdi> <span className={call.looks ? 'question-kind' : 'question-kind changes'}>{kindOf(call)}</span>
      </p>

      {args.length > 0 ? (
        <dl className="question-args">
          {args.map(([name, value], i) => (
            <Value
              // Other content has to be read anew.
              key={`${question?.digest} ${i}`}
              name={name}
              value={value}
              onRead={(read) =>
                setUnread((before) => {
                  if (before.has(i) !== read) return before;
                  const next = new Set(before);
                  if (read) next.delete(i);
                  else next.add(i);
                  return next;
                })
              }
            />
          ))}
        </dl>
      ) : (
        <p className="option-card-desc">Nothing else is sent with it.</p>
      )}

      {warnings.length > 0 && (
        <ul className="question-warnings">
          {warnings.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}

      {call.looks && (
        <p className="option-card-desc">
          On your Mac this is marked as only looking things up. AI-Collab cannot check that.
        </p>
      )}

      <span ref={endRef} className="question-content-end" />
      {waits ? (
        answers
      ) : (
        // Both lie in the same place, so the card keeps its height when the question ends.
        <div className="question-end">
          <p className="question-outcome" aria-hidden="true">
            {outcome}
          </p>
          <div className="question-answers" inert>
            {answers}
          </div>
        </div>
      )}
      <span className="sr-only" role="status">
        {outcome}
      </span>
    </section>
  );
}

/**
 * The buttons stay on screen, so what is sent can lie behind them. Whether its end has come out above them once; true
 * while nobody could look yet. It counts anew when one of `contents` changes: a text that was opened is longer now.
 */
function useSeenToEnd(isOn: boolean, ...contents: DependencyList) {
  const endRef = useRef<HTMLSpanElement | null>(null);
  const actRef = useRef<HTMLDivElement | null>(null);
  const [isSeen, setIsSeen] = useState(true);
  const wasSeen = useRef(false);
  useLayoutEffect(() => {
    wasSeen.current = false;
  }, contents);
  // Before the page is drawn, so that nothing can be allowed in between.
  useLayoutEffect(() => {
    if (!isOn) return;
    const look = () => {
      if (!endRef.current || !actRef.current) return;
      wasSeen.current ||= endRef.current.getBoundingClientRect().bottom <= actRef.current.getBoundingClientRect().top + 1;
      setIsSeen(wasSeen.current);
    };
    look();
    // Any box that scrolls can move it, and so does what grows or shrinks above it, which nothing tells.
    const again = window.setInterval(look, LOOK_AGAIN_MS);
    document.addEventListener('scroll', look, { capture: true, passive: true });
    window.addEventListener('resize', look);
    return () => {
      window.clearInterval(again);
      document.removeEventListener('scroll', look, { capture: true });
      window.removeEventListener('resize', look);
    };
  }, [isOn, ...contents]);
  return { endRef, actRef, isSeen };
}

/** Keeps a form of the page in view when the keyboard comes up and the page gets shorter. */
function useInSight(isShown: boolean) {
  const ref = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    const page = ref.current?.closest('.feed-container');
    if (!isShown || !page || typeof ResizeObserver === 'undefined') return;
    const sizes = new ResizeObserver(() => ref.current?.scrollIntoView({ block: 'nearest' }));
    sizes.observe(page);
    return () => sizes.disconnect();
  }, [isShown]);
  return ref;
}

function CannotSayYes({ why, onSetUp }: { why: string; onSetUp?: () => void }) {
  if (why !== 'not_set_up') return <p className="notice-box">{why}</p>;
  return (
    <div className="notice-box question-setup">
      <span>
        This device cannot say yes yet. Say yes on a phone that is set up, or on your Mac with <code>npm run connections</code>.
      </span>
      {onSetUp && whyNoYes() === null && (
        <button type="button" className="btn-secondary" onClick={onSetUp}>
          Set this device up
        </button>
      )}
    </div>
  );
}

/** What stands in the card when the question is still open after a tap. */
function wordsFor(result: AnswerResult | null, say: CallAnswer['say'], agent: string): string | null {
  if (result === null) return sayNotFinished('nothing was allowed');
  if (result === 'already') return 'It was answered already.';
  if (result === 'over') return say === 'no' ? null : 'It is too late for this one. Nothing was done.';
  if (result === 'other') return `${agent} wants something else by now. Look at it again.`;
  return proofProblem(result);
}

const LONG_CHARS = 90;

interface ValueProps {
  name: string;
  value: string;
  /** Whether its end was on screen. */
  onRead: (read: boolean) => void;
}

/** One value that is sent, whole. A long text has a box of its own, which has to be read to its end. */
function Value({ name, value, onRead }: ValueProps) {
  const isLong = value.length > LONG_CHARS || value.includes('\n');
  return (
    <div className={isLong ? 'question-value is-long' : 'question-value'}>
      <dt>
        <bdi>{name}</bdi>
      </dt>
      {isLong ? <LongText name={name} value={value} onRead={onRead} /> : <dd dir="auto">{value || <em>(empty)</em>}</dd>}
    </div>
  );
}

/** Not in its box as a whole, and not seen to its end yet; or seen since then. */
type Reading = 'fits' | 'unread' | 'read';

function LongText({ name, value, onRead }: ValueProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [reading, setReading] = useState<Reading>('fits');
  const told = useRef(onRead);
  told.current = onRead;

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || isOpen) return;
    // The box can be wider or narrower later on. What was read stays read.
    const look = () =>
      setReading((before) => {
        if (before === 'read' || box.scrollTop + box.clientHeight >= box.scrollHeight - NEAR_END_PX) {
          return before === 'fits' ? 'fits' : 'read';
        }
        return 'unread';
      });
    look();
    box.addEventListener('scroll', look, { passive: true });
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(look);
    sizes?.observe(box);
    return () => {
      box.removeEventListener('scroll', look);
      sizes?.disconnect();
    };
  }, [isOpen, value]);
  const isUnread = reading === 'unread' && !isOpen;
  useLayoutEffect(() => told.current(!isUnread), [isUnread]);

  const chars = `${value.length.toLocaleString('en-US')} characters`;
  return (
    <dd>
      <div
        ref={boxRef}
        dir="auto"
        className={isOpen ? 'question-text is-open' : 'question-text'}
        // For the arrow keys, where there is something to scroll.
        {...(reading !== 'fits' && !isOpen ? { tabIndex: 0, role: 'group', 'aria-label': `${name}, ${chars}` } : {})}
      >
        {value}
      </div>
      {reading !== 'fits' && (
        <div className="question-text-foot">
          <span>{chars}</span>
          <button type="button" className="btn-ghost" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>
            {isOpen ? 'Show less' : 'Show all'}
          </button>
        </div>
      )}
    </dd>
  );
}
