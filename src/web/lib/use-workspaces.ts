import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GivenFile, MachineAnswer, MachineEnd, MachineNews, MachinesOverview, MachineStep, ThreadMachine } from '../../shared/machines.js';
import type { ProviderHealth, ProviderId, ThreadRecord } from '../../shared/types.js';
import type { FullscreenContent } from '../components/MarkdownView.js';
import { ApiClientError } from './api.js';
import { machinesApi } from './api-machines.js';
import { withStep } from './machines.js';

/** How often to look again while workspaces are on screen. They have no event of their own. */
const LOOK_AGAIN_MS = 4_000;

const NEEDS_MAC = 'Your Mac is needed for that, and it cannot be reached. Try again later.';
/** What went wrong, for the owner. */
export const whatHappened = (err: unknown): string =>
  err instanceof ApiClientError ? (err.status === 0 ? NEEDS_MAC : err.message) : 'That did not work. Try again.';

/** An answer as this app knows it. A Mac that does not send the last two has nothing to say about them. */
export type SeenAnswer = MachineAnswer & {
  /** So many more finished files are only in the workspace. */
  moreMade?: number;
  /** The workspace ended before the answer did. */
  endedBy?: MachineEnd;
};

/** Does something, and resolves to a sentence for the owner when it did not work. */
export type Act = (what: () => Promise<MachinesOverview | unknown>) => Promise<string | null>;

export interface WorkspacesState {
  /** Null until the Mac has said it. Without a set-up in it nothing about workspaces belongs on the screen. */
  overview: MachinesOverview | null;
  refresh: () => Promise<void>;
  act: Act;
  /** How the open conversation stands with its workspace. Null: it never had one. */
  news: MachineNews | null;
  /** Files of any kind that the owner sent along in the open conversation. */
  given: GivenFile[];
  /** By message, as far as somebody has looked. Null: that answer had no workspace. */
  answers: Readonly<Record<string, SeenAnswer | null>>;
  load: (messageId: string) => Promise<void>;
  /** The conversation was loaded, or another one is open now. */
  setHere: (threadId: string | null, here?: { machine?: MachineNews; givenFiles?: GivenFile[] }) => void;
  onNews: (threadId: string, news: MachineNews) => void;
  onStep: (step: MachineStep) => void;
  onGiven: (threadId: string, files: readonly GivenFile[]) => void;
}

const NO_FILES: GivenFile[] = [];

const isOverview = (value: unknown): value is MachinesOverview =>
  typeof value === 'object' && value !== null && Array.isArray((value as MachinesOverview).machines);

/** What was seen of a step stays, when an answer from before it comes later. */
function withKnown(next: SeenAnswer, known: SeenAnswer | null | undefined): SeenAnswer {
  if (!known) return next;
  const steps = known.steps.reduce((all, step) => {
    const there = all.find(({ id }) => id === step.id);
    return !there || (there.endedAt === null && step.endedAt !== null) ? withStep(all, step) : all;
  }, next.steps);
  return { ...next, steps };
}

/** The workspaces of the owner, and that of the open conversation. This device keeps nothing of them. */
export function useWorkspaces(opts: {
  /** The Mac can be asked. */
  live: boolean;
  /** This device may show them. */
  allowed: boolean;
  /** Something on screen shows all of them. */
  shown: boolean;
}): WorkspacesState {
  const { live, allowed, shown } = opts;
  const [overview, setOverview] = useState<MachinesOverview | null>(null);
  const [here, setHereState] = useState<{ threadId: string | null; news: MachineNews | null; given: GivenFile[] }>(
    { threadId: null, news: null, given: NO_FILES },
  );
  const [answers, setAnswers] = useState<Readonly<Record<string, SeenAnswer | null>>>({});
  /** Counts up with every change, so that an answer from before it is not shown any more. */
  const newest = useRef(0);

  const show = useCallback((next: MachinesOverview) => {
    setOverview((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next));
  }, []);

  const refresh = useCallback(async () => {
    const asked = (newest.current += 1);
    // What is there stays on screen until the Mac answers again.
    const next = await machinesApi.overview().catch(() => null);
    if (next && newest.current === asked) show(next);
  }, [show]);

  const act = useCallback<Act>(async (what) => {
    newest.current += 1;
    try {
      const next = await what();
      newest.current += 1;
      if (isOverview(next)) show(next);
      else void refresh();
      return null;
    } catch (err) {
      void refresh();
      return whatHappened(err);
    }
  }, [refresh, show]);

  useEffect(() => {
    if (!live) return;
    void refresh();
    const look = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = shown ? window.setInterval(look, LOOK_AGAIN_MS) : undefined;
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('online', look);
    };
  }, [live, shown, refresh]);

  useEffect(() => {
    if (allowed) return;
    newest.current += 1;
    setOverview(null);
    setHereState({ threadId: null, news: null, given: NO_FILES });
    setAnswers({});
  }, [allowed]);

  const load = useCallback(async (messageId: string) => {
    try {
      const next = await machinesApi.answer(messageId);
      setAnswers((all) => ({ ...all, [messageId]: next && withKnown(next, all[messageId]) }));
    } catch {
      // The next step, the end of the answer or coming back brings it.
    }
  }, []);

  const setHere = useCallback<WorkspacesState['setHere']>((threadId, { machine, givenFiles } = {}) => {
    setHereState((now) => ({
      threadId,
      news: machine ?? (now.threadId === threadId ? now.news : null),
      given: givenFiles ?? (now.threadId === threadId ? now.given : NO_FILES),
    }));
  }, []);
  const onNews = useCallback<WorkspacesState['onNews']>((threadId, news) => {
    setHereState((now) => ({ threadId, news, given: now.threadId === threadId ? now.given : NO_FILES }));
  }, []);
  const onStep = useCallback((step: MachineStep) => {
    setAnswers((all) => {
      const known = all[step.messageId] ?? { steps: [], made: [], sentBytes: null };
      return { ...all, [step.messageId]: { ...known, steps: withStep(known.steps, step) } };
    });
  }, []);
  const onGiven = useCallback<WorkspacesState['onGiven']>((threadId, files) => {
    if (files.length === 0) return;
    setHereState((now) => {
      const before = now.threadId === threadId ? now : { threadId, news: null, given: NO_FILES };
      // The Mac may have said already with which message one of them was sent.
      const news = files.filter((file) => file.messageId !== null || !before.given.some(({ id }) => id === file.id));
      return { ...before, given: [...before.given.filter(({ id }) => !news.some((file) => file.id === id)), ...news] };
    });
  }, []);

  const { news, given } = here;
  return useMemo(
    () => ({ overview, refresh, act, news, given, answers, load, setHere, onNews, onStep, onGiven }),
    [overview, refresh, act, news, given, answers, load, setHere, onNews, onStep, onGiven],
  );
}

/** What every question and answer looks at. It stays the same while somebody types, so that none of them is drawn again. */
export interface WorkspaceOfTurnsState extends Pick<WorkspacesState, 'given'> {
  /** Runs that were asked with the workspace. */
  runs: ReadonlySet<string>;
}
export const WorkspaceOfTurns = createContext<WorkspaceOfTurnsState>({ given: NO_FILES, runs: new Set() });

/** For what answers did in the workspace of the open conversation and for the pages about all of them, wherever they stand. */
export interface WorkspaceHereState extends Pick<WorkspacesState, 'overview' | 'news' | 'answers' | 'load' | 'act'> {
  /** The Mac can be reached. Without it nothing can be opened or changed. */
  online: boolean;
  /** What the open conversation, or the next one, has switched on. */
  switched: ThreadMachine | null;
  /** The last answer, once nothing is written any more. Another AI could try what was made in it. */
  tryAfter: string | null;
  providers: readonly ProviderHealth[];
  /** Who can answer now. */
  ready: readonly ProviderId[];
  /** To the page of one workspace, or to all of them. */
  onOpen: (id: string | null) => void;
  onExpand: (item: FullscreenContent) => void;
  onPutInBox: (text: string) => void;
  /** Sends this as the next message, as somebody would who types it. */
  onSay: (text: string) => void;
  onGoOnWithout: (runId: string) => Promise<string | null>;
  /** The workspace of a conversation was switched on or off. */
  onThread: (thread: ThreadRecord) => void;
  onToast: (message: string) => void;
}

export const NO_WORKSPACE_HERE: WorkspaceHereState = {
  overview: null, news: null, answers: {}, load: async () => {}, act: async () => NEEDS_MAC,
  online: false, switched: null, tryAfter: null, providers: [], ready: [],
  onOpen: () => {}, onExpand: () => {}, onPutInBox: () => {}, onSay: () => {}, onGoOnWithout: async () => NEEDS_MAC, onThread: () => {}, onToast: () => {},
};

/** Without an app around it, and in a conversation that never had one, this says nothing. */
export const WorkspaceHere = createContext<WorkspaceHereState>(NO_WORKSPACE_HERE);
