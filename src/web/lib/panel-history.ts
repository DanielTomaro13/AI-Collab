import { useEffect, useRef, useState } from 'react';

/**
 * Every open panel has an entry of its own in the browser's history. Going back, with the button or
 * a swipe, takes that entry away, which closes the panel and leaves the conversation behind it.
 */
interface Panel {
  open: boolean;
  close: () => void;
}

/** How many panels are open at this place in the history. */
const panelsHere = () => (window.history.state as { panels?: number } | null)?.panels ?? 0;

/** Set while the browser goes back because of us. That takes a moment. */
let unwinding: number | null = null;
let afterwards: (() => void) | null = null;

function unwind(count: number): void {
  // A browser that does not move must not hold up the next conversation.
  unwinding = window.setTimeout(settle, 1000);
  window.history.go(-count);
}

function settle(): boolean {
  if (unwinding === null) return false;
  window.clearTimeout(unwinding);
  unwinding = null;
  const next = afterwards;
  afterwards = null;
  next?.();
  return true;
}

export function goToPath(path: string, replace: boolean): void {
  if (unwinding !== null) {
    afterwards = () => goToPath(path, replace);
    return;
  }
  if (window.location.pathname === path) return;
  // In place of an open panel, which going back from there should not bring up again.
  if (replace || panelsHere() > 0) window.history.replaceState(null, '', path);
  else window.history.pushState(null, '', path);
}

export function usePanelHistory(panels: Record<string, Panel>): void {
  const latest = useRef(panels);
  latest.current = panels;
  /** The open ones, with the one on top at the end. */
  const stack = useRef<string[]>([]);

  const [sync] = useState(() => () => {
    const open = Object.keys(latest.current).filter((name) => latest.current[name]!.open);
    stack.current = [...stack.current, ...open]
      .filter((name, i, all) => open.includes(name) && all.indexOf(name) === i);
    if (unwinding !== null) return;
    const here = panelsHere();
    for (let n = here + 1; n <= open.length; n += 1) window.history.pushState({ panels: n }, '');
    if (here > open.length) unwind(here - open.length);
  });

  useEffect(sync);

  useEffect(() => {
    const onPopState = () => {
      const closed = settle() ? [] : stack.current.slice(panelsHere());
      if (closed.length === 0) sync();
      const drawn = latest.current;
      const closing = closed.reverse().filter((name) => drawn[name]);
      // Closed from here on, not only once that is drawn: an effect of what was drawn before can still come, and would
      // bring their entries back.
      latest.current = { ...drawn, ...Object.fromEntries(closing.map((name) => [name, { ...drawn[name]!, open: false }])) };
      for (const name of closing) drawn[name]!.close();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [sync]);
}
