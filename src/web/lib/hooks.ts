import { useEffect, useRef, useState, type RefObject } from 'react';

/** The time, once a second while `running`. */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

/**
 * Opens a native dialog as a modal sheet. The control that opened it gets the focus back when it
 * closes; Safari does not focus a button that is tapped, so the browser alone cannot do that.
 */
export function useSheet(open: boolean): RefObject<HTMLDialogElement | null> {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      openerRef.current = findOpener();
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected && document.activeElement !== opener) {
        opener.focus({ preventScroll: true });
      }
    }
  }, [open]);

  return dialogRef;
}

let lastPressed: HTMLElement | null = null;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as Element | null;
      lastPressed = target?.closest?.<HTMLElement>('button, a, summary') ?? null;
    },
    true,
  );
}

/** The control that opened a sheet or list, also in Safari, which does not focus a tapped button. */
export function findOpener(): HTMLElement | null {
  const focused = document.activeElement as HTMLElement | null;
  return focused && focused !== document.body ? focused : lastPressed;
}
