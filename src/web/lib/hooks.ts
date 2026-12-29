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
 * The same props with functions that stay the same and always call the latest ones, so that a
 * component wrapped in `memo` is only drawn again when its data changed.
 */
export function useStableCallbacks<T extends object>(props: T): T {
  const latest = useRef(props);
  latest.current = props;
  const stable = useRef<Partial<T>>({});
  const result = { ...props };
  for (const key of Object.keys(props) as Array<keyof T>) {
    if (typeof props[key] !== 'function') continue;
    stable.current[key] ??= ((...args: unknown[]) =>
      (latest.current[key] as (...a: unknown[]) => unknown)(...args)) as T[keyof T];
    result[key] = stable.current[key]!;
  }
  return result;
}

/** Every sheet that was opened, with the latest at the end. */
let opened: HTMLDialogElement[] = [];

/** The sheet that covers everything else. The page itself does not tell which one that is. */
export function topSheet(): HTMLDialogElement | null {
  opened = opened.filter((dialog) => dialog.open && dialog.isConnected);
  return opened.at(-1) ?? null;
}

/**
 * Opens a native dialog as a modal sheet. The control that opened it gets the focus back when it
 * closes; Safari does not focus a button that is tapped, so the browser alone cannot do that.
 * `instead` gets it when the sheet did something that took that control away.
 */
export function useSheet(open: boolean, instead?: () => HTMLElement | null): RefObject<HTMLDialogElement | null> {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const insteadRef = useRef(instead);
  insteadRef.current = instead;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      openerRef.current = findOpener();
      dialog.showModal();
      opened = [...opened.filter((other) => other !== dialog), dialog];
    } else if (!open && dialog.open) {
      dialog.close();
      const opener = openerRef.current;
      openerRef.current = null;
      if (!opener?.isConnected) insteadRef.current?.()?.focus();
      else if (document.activeElement !== opener) opener.focus({ preventScroll: true });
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

/**
 * The control that opened a sheet or list, also in Safari. There a tapped button does not get the
 * focus, but the page or whatever around the button can have it.
 */
export function findOpener(): HTMLElement | null {
  const focused = document.activeElement as HTMLElement | null;
  return !focused || focused === document.body || focused.contains(lastPressed) ? lastPressed : focused;
}
