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
  /** Everything in it. */
  contentRef: RefObject<HTMLElement | null>,
  /** False while the owner reads further up. */
  pinnedRef: RefObject<boolean>,
  /** Where the page was last, so that this is not taken for a move of the owner. */
  lastTopRef: RefObject<number>,
  calls: readonly ToolCallView[],
) {
  const waiting = calls.filter(isWaitingCall).map(({ id }) => id);
  const waitingRef = useRef(waiting);
  const before = useRef<string[]>([]);
  /**
   * The question that stands still, and how far down in the page it was. Only text above it changes that number, no
   * scrolling does, so a scroll that the browser reports in the middle of new text is not taken for a new place.
   */
  const held = useRef<{ id: string; down: number } | null>(null);
  waitingRef.current = waiting;
  /** Empty space at the end, in px: a short conversation has nothing to scroll that could make up for new text. */
  const room = useRef(0);
  const height = useRef(0);

  const setRoom = useCallback(
    (px: number) => {
      room.current = px;
      if (contentRef.current) contentRef.current.style.paddingBottom = px > 0 ? `${px}px` : '';
    },
    [contentRef],
  );

  const topOf = useCallback(
    (id: string): number | null => {
      const feed = feedRef.current;
      const card = cardOf(id);
      return feed && card ? card.getBoundingClientRect().top - feed.getBoundingClientRect().top : null;
    },
    [feedRef],
  );

  /** Remembers the first question on the screen. */
  const holdQuestion = useCallback(() => {
    const before = held.current;
    held.current = null;
    const feed = feedRef.current;
    for (const id of feed ? waitingRef.current : []) {
      const now = topOf(id);
      if (now === null) continue;
      const down = before?.id === id ? before.down : feed!.scrollTop + now;
      const top = down - feed!.scrollTop;
      if (top >= feed!.clientHeight || top + cardOf(id)!.offsetHeight <= 0) continue;
      held.current = { id, down };
      break;
    }
    // Some browsers make up for new text by themselves. Only one of the two may do it.
    feed?.toggleAttribute('data-holds', held.current !== null);
  }, [feedRef, topOf]);

  /** After the page became longer or shorter. */
  const keepQuestion = useCallback(() => {
    const feed = feedRef.current;
    if (!feed || !contentRef.current) return;
    const grown = contentRef.current.offsetHeight - room.current - height.current;
    height.current += grown;
    // Nobody is asked any more: new text takes the empty space, so that this does not move the page either.
    if (room.current > 0 && grown > 0 && waitingRef.current.length === 0) setRoom(Math.max(0, room.current - grown));
    if (!held.current) return;
    const { id, down } = held.current;
    const top = topOf(id);
    if (top === null) return;
    const now = feed.scrollTop + top;
    if (Math.abs(now - down) < 1) return;
    held.current.down = now;
    const target = feed.scrollTop + now - down;
    feed.scrollTop = target;
    const missing = target - feed.scrollTop;
    if (missing >= 1) {
      setRoom(room.current + missing);
      feed.scrollTop = target;
    }
    lastTopRef.current = feed.scrollTop;
  }, [feedRef, contentRef, lastTopRef, topOf, setRoom]);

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

  /** For another question or conversation. */
  const clearRoom = useCallback(() => setRoom(0), [setRoom]);
  return { asksOwner: waiting.length > 0, holdQuestion, keepQuestion, clearRoom };
}
