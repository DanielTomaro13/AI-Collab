import { useEffect, useRef } from 'react';
import type { ThreadSummary } from '../../shared/types.js';

/** So long the Mac may take to say what is new when the list opens. Nobody has picked a row by then. */
const SETTLES_MS = 700;

type Row = Pick<ThreadSummary, 'id' | 'updatedAt'>;

/**
 * The time by which a conversation stands in the list. While the list lies open it stays as it was: a row that has news
 * would jump to the top, and the finger on its way to another one would land beside it.
 */
export function useHeldOrder(isOpen: boolean): (thread: Row) => number {
  const held = useRef(new Map<string, number>());
  const since = useRef<number | null>(null);
  if (!isOpen) since.current = null;
  else since.current ??= Date.now();

  useEffect(() => {
    if (!isOpen) return;
    // It may have lain open for hours.
    const comeBack = () => {
      if (document.visibilityState === 'visible') since.current = Date.now();
    };
    document.addEventListener('visibilitychange', comeBack);
    return () => document.removeEventListener('visibilitychange', comeBack);
  }, [isOpen]);

  const holds = since.current !== null && Date.now() - since.current > SETTLES_MS;
  return ({ id, updatedAt }) => {
    if (!holds || !held.current.has(id)) held.current.set(id, updatedAt);
    return held.current.get(id)!;
  };
}
