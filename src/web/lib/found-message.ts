import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { MessageRecord } from '../../shared/types.js';
import { markWords, unmarkWords, type FoundMessage } from './find.js';

const GAP_PX = 10;

/** How far to scroll so that the message starts at the top, or its first found word is in view. */
function measure(feed: Element, message: Element, word: Range | null): number {
  const top = feed.getBoundingClientRect().top;
  const start = message.getBoundingClientRect().top - top - GAP_PX;
  if (!word?.startContainer.isConnected) return start;
  const below = word.getBoundingClientRect().bottom - top;
  return below - start < feed.clientHeight * 0.75 ? start : below - feed.clientHeight * 0.4;
}

interface FoundMessageOptions {
  feedRef: RefObject<HTMLElement | null>;
  found: FoundMessage | null;
  messages: MessageRecord[];
  /** For a message that is part of its turn but not on the page, such as a draft of a team. */
  onOpenText: (message: MessageRecord, terms: string[]) => void;
}

/**
 * Shows the message that was opened from the search and keeps it in place while the page around it
 * still grows, until the owner scrolls or taps.
 */
export function useFoundMessage({ feedRef, found, messages, onOpenText }: FoundMessageOptions) {
  const heldRef = useRef<{ element: Element; word: Range | null } | null>(null);
  const message = found ? messages.find((m) => m.id === found.messageId) : undefined;
  const latest = useRef({ message, onOpenText });
  latest.current = { message, onOpenText };

  const isLoaded = message !== undefined;
  useEffect(() => {
    heldRef.current = null;
    const feed = feedRef.current;
    const { message, onOpenText } = latest.current;
    if (!feed || !found || !message) return;
    const card = feed.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(message.id)}"]`);
    const run = CSS.escape(message.runId ?? '');
    const element = card ?? feed.querySelector(`[data-turn-id="${run}"], [data-part-ids~="${run}"]`);
    if (!element) return;
    heldRef.current = { element, word: card && markWords(card, found.terms) };
    if (card) {
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
    } else {
      onOpenText(message, found.terms);
    }
    return unmarkWords;
  }, [feedRef, found, isLoaded]);

  /** False when there is nothing to keep in place. */
  const keepFound = useCallback((): boolean => {
    const feed = feedRef.current;
    const held = heldRef.current;
    if (!feed || !held?.element.isConnected) return false;
    const distance = measure(feed, held.element, held.word);
    if (Math.abs(distance) >= 1) feed.scrollTop += distance;
    return true;
  }, [feedRef]);

  const releaseFound = useCallback(() => {
    heldRef.current = null;
  }, []);

  return { keepFound, releaseFound };
}
