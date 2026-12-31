import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EMPTY_MEMORY,
  type AnswerSuggestion,
  type MemoryLine,
  type MemoryView,
  type SaveLine,
  type SavedLine,
} from '../../shared/memory.js';
import { ApiClientError } from './api.js';
import { memoryApi } from './api-memory.js';
import type { Toast } from './use-library-entries.js';

/** Several events in a row are one reason to ask the Mac. */
const ASK_AGAIN_MS = 150;
/** How long a notice offers its button. */
const UNDO_MS = 8_000;

const NEEDS_MAC = 'Your Mac is needed for that, and it cannot be reached. Try again later.';
const ANSWERED = 'You answered this on another device already.';
/** Below the changed words of a suggestion that does not wait any more. The next attempt is a line of its own. */
const KEEP_WORDS = 'Tap Remember again to keep these words as well.';
const STOPPED =
  'You said no three times, so the app stops suggesting. You can switch it on again under Your AIs.';

export type SaveLineResult =
  | { ok: true; line: MemoryLine }
  | {
      ok: false;
      /** For the owner, below the field. */
      message: string;
      /** What the next attempt builds on: the version that is there now, or null when there is none any more. */
      basedOn: number | null;
    };

export interface MemoryState {
  view: MemoryView;
  /** The Mac has said what is remembered. Before that, `view` is empty and says nothing. */
  loaded: boolean;
  /** The Mac was asked and did not answer. */
  failed: boolean;
  /** The Mac can be reached. Without it nothing can be changed, and every button is off. */
  online: boolean;
  refresh: () => Promise<void>;
  /** After an event: something was suggested or answered. */
  reloadSoon: () => void;
  /** Adds or changes a line and says so. A new one has an id from `generateIdempotencyKey()` and `basedOn: null`. */
  save: (id: string, line: Omit<SaveLine, 'was'>) => Promise<SaveLineResult>;
  /** Deletes a line, with an undo. */
  remove: (line: MemoryLine) => Promise<void>;
  /** Everything that is remembered, and everything that waits. */
  clear: () => Promise<void>;
  /** Answers a suggestion, with an undo. Resolves to a sentence for the owner when that did not work and it still waits. */
  answer: (id: string, given: Exclude<AnswerSuggestion, { act: 'back' }>) => Promise<string | null>;
  setSuggests: (on: boolean) => Promise<void>;
  /** Forgets what the owner said no to. */
  askAgain: () => Promise<void>;
}

const nothing = async () => {};

/** Where there is no app around it. */
export const NO_MEMORY_STATE: MemoryState = {
  view: EMPTY_MEMORY,
  loaded: false,
  failed: false,
  online: false,
  refresh: nothing,
  reloadSoon: () => {},
  save: async () => ({ ok: false, message: NEEDS_MAC, basedOn: null }),
  remove: nothing,
  clear: nothing,
  answer: async () => NEEDS_MAC,
  setSuggests: nothing,
  askAgain: nothing,
};

const withLine = (view: MemoryView, line: MemoryLine): MemoryView => ({
  ...view,
  lines: [...view.lines.filter(({ id }) => id !== line.id), line].sort((a, b) => a.createdAt - b.createdAt),
});
const withoutLine = (view: MemoryView, id: string): MemoryView => ({
  ...view,
  lines: view.lines.filter((line) => line.id !== id),
});
const withoutWaiting = (view: MemoryView, id: string): MemoryView => ({
  ...view,
  waiting: view.waiting.filter((one) => one.id !== id),
});

function describe(err: unknown): string {
  if (!(err instanceof ApiClientError)) return 'Could not save that. Try again.';
  return err.status === 0 ? NEEDS_MAC : err.message;
}

/**
 * What is remembered, as the Mac has it. This device keeps no copy: it is loaded when the app comes to the front, when
 * a page that shows it opens, and after an event.
 */
export function useMemory(opts: {
  /** The Mac can be asked. */
  live: boolean;
  /** The Mac answers at the moment. */
  online: boolean;
  /** This device may show it. Once it is signed out, nothing stays on screen for whoever comes next. */
  allowed: boolean;
  /** A page that shows it is on screen. */
  shown: boolean;
  onToast: Toast;
}): MemoryState {
  const { live, online, allowed, shown, onToast } = opts;
  const [view, setView] = useState(EMPTY_MEMORY);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  /** Counts up with every change, so that an answer from before it is not shown any more. */
  const newest = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  const show = useCallback((change: (view: MemoryView) => MemoryView) => {
    newest.current += 1;
    setView(change);
  }, []);

  const refresh = useCallback(async () => {
    const asked = (newest.current += 1);
    try {
      const next = await memoryApi.view();
      if (newest.current !== asked) return;
      setView((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      setLoaded(true);
      setFailed(false);
    } catch {
      if (newest.current === asked) setFailed(true);
    }
  }, []);

  const reloadSoon = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void refresh(), ASK_AGAIN_MS);
  }, [refresh]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (allowed) return;
    show(() => EMPTY_MEMORY);
    setLoaded(false);
    setFailed(false);
  }, [allowed, show]);

  useEffect(() => {
    if (!live) return;
    const look = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', look);
    return () => {
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('online', look);
    };
  }, [live, refresh]);

  const reachable = live && online;
  useEffect(() => {
    // Also when the page opens: another device may have changed something since it was open the last time.
    if (reachable) void refresh();
  }, [reachable, shown, refresh]);

  const actions = useMemo(() => {
    const undo = (onAction: () => void) => ({ actionLabel: 'Undo', durationMs: UNDO_MS, onAction });
    /** Does something with the Mac, and otherwise says why not and shows what is true there. */
    const attempt = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (err) {
        onToast(describe(err));
        void refresh();
      }
    };

    const setSuggests = (on: boolean) =>
      attempt(async () => {
        const next = await memoryApi.setSuggests(on);
        show(() => next);
      });

    const sayRemembered = ({ line, offer }: SavedLine) => {
      if (offer) {
        onToast('Remembered. The app can suggest such things after an answer.', {
          actionLabel: 'Turn on',
          durationMs: UNDO_MS,
          onAction: () => void setSuggests(true),
        });
        return;
      }
      const takeBack = async () => {
        await memoryApi.removeLine(line.id);
        show((now) => withoutLine(now, line.id));
      };
      onToast('Remembered.', undo(() => void attempt(takeBack)));
    };

    const save: MemoryState['save'] = async (id, line) => {
      try {
        const saved = await memoryApi.saveLine(id, line);
        show((now) => withLine(now, saved.line));
        if (line.basedOn === null) sayRemembered(saved);
        else onToast('Saved');
        return { ok: true, line: saved.line };
      } catch (err) {
        const problem = err instanceof ApiClientError ? err : null;
        const other = problem?.line;
        if (other) {
          show((now) => withLine(now, other));
          return { ok: false, basedOn: other.updatedAt, message: `${describe(err)} Save again to keep yours.` };
        }
        if (problem?.status === 404) {
          show((now) => withoutLine(now, id));
          return { ok: false, basedOn: null, message: `${describe(err)} Save again to keep it.` };
        }
        return { ok: false, basedOn: line.basedOn, message: describe(err) };
      }
    };

    const remove = (line: MemoryLine) =>
      attempt(async () => {
        const removed = await memoryApi.removeLine(line.id);
        show((now) => withoutLine(now, line.id));
        if (!removed) return;
        const { id, text, agent, cameFrom, createdAt, threadId, messageId } = removed;
        const from = threadId && messageId ? { from: { threadId, messageId } } : {};
        const bringBack = async () => {
          const back = await memoryApi.saveLine(id, { text, agent, basedOn: null, was: { cameFrom, createdAt }, ...from });
          show((now) => withLine(now, back.line));
        };
        onToast('Deleted. Answers that were already written stay as they are.', undo(() => void attempt(bringBack)));
      });

    const clear = () =>
      attempt(async () => {
        const next = await memoryApi.forgetEverything();
        show(() => next);
        onToast('Everything is forgotten.');
      });

    const askAgain = () =>
      attempt(async () => {
        const next = await memoryApi.askAgain();
        show(() => next);
        onToast('The app may ask about them again.');
      });

    const answer: MemoryState['answer'] = async (id, given) => {
      try {
        const now = await memoryApi.answer(id, given);
        show((prev) => (now.line ? withLine(withoutWaiting(prev, id), now.line) : withoutWaiting(prev, id)));
        // The switch and the number of noes may have changed as well.
        void refresh();
        const { line } = now;
        // Another device may have answered first, with other words or for somebody else.
        const isMine =
          now.state === given.act &&
          (given.act === 'no' ||
            ((given.text === undefined || given.text === line?.text) && (given.agent === undefined || given.agent === line?.agent)));
        if (!isMine && given.act === 'yes' && given.text !== undefined) return `${ANSWERED} ${KEEP_WORDS}`;
        const takeBack = async () => {
          await memoryApi.answer(id, { act: 'back' });
          await refresh();
        };
        const said =
          !isMine
            ? ANSWERED
            : now.stopped
              ? STOPPED
              : now.state === 'yes'
                ? 'Remembered.'
                : 'It will not ask for this again.';
        onToast(said, isMine ? undo(() => void attempt(takeBack)) : {});
        return null;
      } catch (err) {
        if (!(err instanceof ApiClientError) || err.status !== 404) return describe(err);
        show((prev) => withoutWaiting(prev, id));
        void refresh();
        if (given.act === 'yes' && given.text !== undefined) return `${describe(err)} ${KEEP_WORDS}`;
        onToast(describe(err));
        return null;
      }
    };

    return { save, remove, clear, answer, setSuggests, askAgain };
  }, [onToast, refresh, show]);

  return useMemo(
    () => ({ view, loaded, failed, online: reachable, refresh, reloadSoon, ...actions }),
    [view, loaded, failed, reachable, refresh, reloadSoon, actions],
  );
}
