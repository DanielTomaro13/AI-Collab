import { useEffect, useState } from 'react';
import type { ToolCallView } from '../../../shared/connections.js';
import type { ThreadSummary } from '../../../shared/types.js';
import { AGENT_META } from '../../lib/format.js';
import { isWaitingCall, titleOf } from '../../lib/tool-calls.js';
import { cardOf } from '../../lib/use-question-place.js';
import { ChevronIcon, QuestionIcon } from '../Icons.js';

interface QuestionBarProps {
  /** Those with `waitingCalls` have a question for the owner. */
  threads: ThreadSummary[];
  activeThreadId: string | null;
  /** Of the open conversation. */
  calls: ToolCallView[];
  onOpenThread: (threadId: string) => void;
}

/** Above the message box of every conversation: somewhere an agent waits for the owner. */
export function QuestionBar({ threads, activeThreadId, calls, onOpenThread }: QuestionBarProps) {
  const here = calls.filter(isWaitingCall);
  const elsewhere = threads.filter((thread) => thread.id !== activeThreadId && thread.waitingCalls);
  const next = elsewhere[0];
  if (here.length === 0 && !next) return null;
  return (
    <>
      <Announce
        text={here
          .map((call) => `${titleOf(call)}${call.because === 'again' ? ' once more' : ''}: ${call.title}. It waits for your answer.`)
          .join(' ')}
      />
      {here.length > 0 && <GoToQuestion calls={here} />}
      {next && (
        <button type="button" className="question-bar" onClick={() => onOpenThread(next.id)}>
          <QuestionIcon size={18} />
          <span>
            A question for you in “{next.title}”
            {elsewhere.length > 1 && ` and in ${elsewhere.length - 1} more`}
          </span>
          <ChevronIcon size={16} className="question-bar-go" />
        </button>
      )}
    </>
  );
}

/** Only while no question of this conversation is on screen. It lies above the page, so that nothing moves. */
function GoToQuestion({ calls }: { calls: ToolCallView[] }) {
  const [isOnScreen, setIsOnScreen] = useState(true);
  const ids = calls.map(({ id }) => id).join();
  // A step that is asked about anew has a new card.
  const moments = calls.map(({ askedAt }) => askedAt).join();
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const cards = ids.split(',').flatMap((id) => cardOf(id) ?? []);
    const seen = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (isIntersecting) seen.add(target);
          else seen.delete(target);
        }
        setIsOnScreen(seen.size > 0);
      },
      // Who wants what has to be on screen, not only the edge of the card.
      { root: document.querySelector('.feed-container'), rootMargin: '-40px 0px -72px 0px' },
    );
    for (const card of cards) observer.observe(card);
    return () => observer.disconnect();
  }, [ids, moments]);

  if (isOnScreen) return null;
  const agent = AGENT_META[calls[0]!.agent].name;
  return (
    <button
      type="button"
      className="live-updates-pill question-pill"
      onClick={() => {
        const card = cardOf(calls[0]!.id);
        card?.scrollIntoView({ block: 'start' });
        card?.focus({ preventScroll: true });
      }}
    >
      <QuestionIcon size={18} />
      {calls.length === 1 ? `${agent} has a question for you` : `${calls.length} questions for you`}
    </button>
  );
}

/** Screen readers say what changes in a place that was there before, so it is empty at first. */
function Announce({ text }: { text: string }) {
  const [said, setSaid] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSaid(text), 100);
    return () => window.clearTimeout(timer);
  }, [text]);
  return (
    <span className="sr-only" role="status">
      {said}
    </span>
  );
}
