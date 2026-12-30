import { useCallback, useEffect, useRef, useState } from 'react';
import { sayNoRoom } from '../../shared/connection-words.js';
import type { AnswerResult, ConnectionsOverview, ConnectionView, LowerBody } from '../../shared/connections.js';
import { ApiClientError } from './api.js';
import { connectionsApi } from './api-connections.js';
import { faceWords, sayNotFinished, sayYes, setUpYes } from './yes.js';

/** How often to look for what was changed on the Mac while connections are on screen. */
const LOOK_AGAIN_MS = 15_000;
/** Where the choices for a conversation stand that does not exist yet. */
const NEW = 'new';
const NONE: readonly string[] = [];

export interface ConnectionsState {
  /** With what is on in the open conversation, or in the next one. Null until the Mac has said it. */
  overview: ConnectionsOverview | null;
  /** The Mac was asked and did not answer. */
  failed: boolean;
  /** Whether this one is on in the open conversation, or will be in the next one. */
  isOnHere: (connection: Pick<ConnectionView, 'id'>) => boolean;
  /** Whether a service, by the name that the library calls it, is on in this conversation. */
  isOn: (service: string) => boolean;
  /** Whether it is connected and works, so that it could be switched on here. Asks the Mac if it has not said it yet. */
  canBeOn: (service: string) => Promise<boolean>;
  /** What is on in this conversation and can be used. */
  on: ConnectionView[];
  /** The same for a few words. Until the Mac has said the names, there is only how many. */
  namesOn: string[];
  /** Ids for a conversation that does not exist yet. */
  forNewThread: string[];
  refresh: () => Promise<void>;
  /** Each resolves to a sentence for the owner when it did not work. */
  switchOn: (id: string) => Promise<string | null>;
  switchOff: (id: string) => Promise<string | null>;
  lower: (id: string, change: LowerBody) => Promise<string | null>;
  /** Lets this device say yes, with the number that the Mac shows. */
  setUp: (code: string) => Promise<string | null>;
}

/** Without its sign-in, or before it was finished on the Mac, no agent gets it. */
export const isUsable = ({ isOn, problem }: Pick<ConnectionView, 'isOn' | 'problem'>): boolean =>
  isOn && problem?.kind !== 'sign_in' && problem?.kind !== 'not_finished';

/** What a proof led to, in words. Null when it counted. */
export function proofProblem(result: AnswerResult): string | null {
  switch (result) {
    case 'taken':
    case 'already':
      return null;
    case 'proof_old':
      return 'Please tap once more.';
    case 'no_key':
      return 'First let this device say yes. It takes a minute at your Mac.';
    case 'proof_wrong':
      return `This device was not recognized. If your Mac has a new address, set up ${faceWords()} once more.`;
    default:
      return 'This has changed meanwhile. Look at it again.';
  }
}

interface ConnectionsOptions {
  live: boolean;
  allowed: boolean;
  /** They are on screen. */
  shown: boolean;
  /** Null for the next new conversation. */
  threadId: string | null;
  /** Ids of those that are on in the conversation, as it was loaded. */
  idsOn?: readonly string[];
  /** An agent waits for the owner here, and this device needs to know how it says yes. */
  hasQuestion: boolean;
}

const wordsOf = (err: unknown) => (err instanceof ApiClientError ? err.message : 'Could not change that. Try again.');

/** The services that agents may use. The Mac is only asked where something on screen is about them. */
export function useConnections({
  live,
  allowed,
  shown,
  threadId,
  idsOn = NONE,
  hasQuestion,
}: ConnectionsOptions): ConnectionsState | null {
  const place = threadId ?? NEW;
  const [loaded, setLoaded] = useState<{ place: string; overview: ConnectionsOverview } | null>(null);
  const [failed, setFailed] = useState(false);
  /** What was switched on before there is a conversation. The Mac lets this device begin one with it. */
  const [forNew, setForNew] = useState<string[]>([]);
  const latest = useRef({ place, loaded });
  latest.current = { place, loaded };
  const newest = useRef(0);

  const refresh = useCallback(async () => {
    const asked = latest.current.place;
    const count = (newest.current += 1);
    const isNewest = () => newest.current === count && latest.current.place === asked;
    try {
      const overview = await connectionsApi.overview(asked);
      if (!isNewest()) return;
      setLoaded({ place: asked, overview });
      setFailed(false);
      // The permission ends after an hour, and with the app on the Mac.
      if (asked === NEW) setForNew((ids) => ids.filter((id) => overview.connections.some((one) => one.id === id && one.isOnHere)));
    } catch {
      if (isNewest()) setFailed(true);
    }
  }, []);

  /** Changes whenever the conversation says something new about them. Empty: it has nothing to do with them. */
  const signs = [...idsOn, ...(hasQuestion ? ['asks'] : [])].join();
  const isNeeded = shown || signs !== '';
  useEffect(() => {
    if (!live || !isNeeded) return;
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
  }, [live, shown, isNeeded, signs, place, refresh]);

  useEffect(() => {
    if (!allowed) setLoaded(null);
    // What was chosen for the next conversation went along into it, or waits there no longer.
    if (!allowed || threadId) setForNew([]);
  }, [allowed, threadId]);

  if (!allowed) return null;

  const overview = loaded?.overview ?? null;
  const connections = overview?.connections ?? [];
  const isOnHere: ConnectionsState['isOnHere'] = ({ id }) => {
    if (!threadId) return forNew.includes(id);
    if (loaded?.place !== place) return idsOn.includes(id);
    return connections.some((one) => one.id === id && one.isOnHere);
  };
  const on = connections.filter((one) => isUsable(one) && isOnHere(one));

  /** Shows what came of it. A refusal can mean that something is not as it was shown. */
  const change = async (act: () => Promise<string | null>): Promise<string | null> => {
    try {
      return await act();
    } catch (err) {
      return wordsOf(err);
    } finally {
      await refresh();
    }
  };

  return {
    overview,
    failed,
    isOnHere,
    isOn: (service) => on.some((one) => one.service === service),
    canBeOn: async (service) => {
      const known = overview ?? (await connectionsApi.overview(place).catch(() => null));
      return known?.connections.some((one) => one.service === service && isUsable(one)) ?? false;
    },
    on,
    namesOn: overview ? on.map(({ name }) => name) : idsOn.map(() => 'Connection'),
    forNewThread: threadId ? [] : forNew,
    refresh,
    switchOn: (id) =>
      change(async () => {
        const { challenge, isOnHere: isAllowed } = connections.find((one) => one.id === id) ?? {};
        // Allowed already, before this page was loaded.
        if (!isAllowed) {
          if (!overview?.yesKey) return proofProblem('no_key');
          if (!challenge) return proofProblem('other');
          const noRoom = sayNoRoom(connections.filter((one) => one.id === id || one.isOnHere));
          if (noRoom) return noRoom;
          const proof = await sayYes(challenge, overview.yesKey.credentialId);
          if (!proof) return sayNotFinished('it stays off');
          const problem = proofProblem(await connectionsApi.switchOn(threadId, id, proof));
          if (problem) return problem;
        }
        if (!threadId) setForNew((ids) => [...new Set([...ids, id])]);
        return null;
      }),
    switchOff: (id) =>
      change(async () => {
        if (!threadId) setForNew((ids) => ids.filter((one) => one !== id));
        await connectionsApi.switchOff(place, id);
        return null;
      }),
    lower: (id, body) =>
      change(async () => {
        await connectionsApi.lower(id, body);
        return null;
      }),
    setUp: (code) => change(() => setUpYes(code)),
  };
}
