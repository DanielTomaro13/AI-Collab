import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import type { ToolCallView } from '../../shared/connections.js';
import { isWaitingCall } from './tool-calls.js';

const GAP_PX = 10;

/** The card of a question on the page. */
export const cardOf = (callId: string): HTMLElement | null => document.getElementById(`question-${callId}`);

/**
 * Brings a question of an agent into view, once, and keeps it where it is while text above it grows: a button must not
 * move under a finger. A second question never moves the page while the first one waits.
 */
export function useQuestionPlace(
  feedRef: RefObject<HTMLElement | null>,
  /** False while the owner reads further up. */
  pinnedRef: RefObject<boolean>,
  /** Where the page was last, so that this is not taken for a move of the owner. */
  lastTopRef: RefObject<number>,
  calls: readonly ToolCallView[],
) {
  const waiting = calls.filter(isWaitingCall).map(({ id }) => id);
  const waitingRef = useRef(waiting);
  const before = useRef<string[]>([]);
  const held = useRef<{ id: string; top: number } | null>(null);
  waitingRef.current = waiting;

  const topOf = useCallback(
    (id: string): number | null => {
      const feed = feedRef.current;
      const card = cardOf(id);
      return feed && card ? card.getBoundingClientRect().top - feed.getBoundingClientRect().top : null;
    },
    [feedRef],
  );

  /** Remembers where the first question on the screen stands. */
  const holdQuestion = useCallback(() => {
    held.current = null;
    const height = feedRef.current?.clientHeight ?? 0;
    for (const id of waitingRef.current) {
      const top = topOf(id);
      if (top === null || top >= height || top + cardOf(id)!.offsetHeight <= 0) continue;
      held.current = { id, top };
      return;
    }
  }, [feedRef, topOf]);

  /** After the page became longer or shorter. */
  const keepQuestion = useCallback(() => {
    const feed = feedRef.current;
    if (!feed || !held.current) return;
    const top = topOf(held.current.id);
    if (top === null || Math.abs(top - held.current.top) < 1) return;
    feed.scrollTop += top - held.current.top;
    lastTopRef.current = feed.scrollTop;
  }, [feedRef, lastTopRef, topOf]);

  const ids = waiting.join();
  useLayoutEffect(() => {
    const now = waitingRef.current;
    const isFirst = before.current.length === 0;
    before.current = now;
    const feed = feedRef.current;
    const top = now[0] === undefined ? null : topOf(now[0]);
    if (feed && top !== null && isFirst && pinnedRef.current) {
      const height = cardOf(now[0]!)!.offsetHeight;
      const below = top + height + GAP_PX - feed.clientHeight;
      // As a whole where it fits, and otherwise from its top.
      if (below > 0) feed.scrollTop += Math.min(below, top - GAP_PX);
      lastTopRef.current = feed.scrollTop;
    }
    holdQuestion();
  }, [ids, feedRef, pinnedRef, lastTopRef, topOf, holdQuestion]);

  return { asksOwner: waiting.length > 0, holdQuestion, keepQuestion };
}
