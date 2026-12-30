import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnswerResult, ToolCallView } from '../../shared/connections.js';
import { connectionsApi } from './api-connections.js';
import { isWaitingCall } from './tool-calls.js';
import { sayYes } from './yes.js';

/** What the owner taps under a question. `why` is an optional line for the agent. */
export type CallAnswer = { say: 'once' | 'always' } | { say: 'no'; why?: string };
/** Null: the owner did not go through with it. */
export type AnswerCall = (call: ToolCallView, answer: CallAnswer) => Promise<AnswerResult | null>;

export interface ToolCallsState {
  /** The steps in connections in the open conversation, the oldest first. */
  calls: ToolCallView[];
  /** After `tools.updated`. */
  reloadSoon: () => void;
  answer: AnswerCall;
}

/** Several events in a row are one reason to ask the Mac. */
const ASK_AGAIN_MS = 150;
/** What this device signs for a yes is good for at least 5 minutes, and a question can wait longer. */
const NEW_CHALLENGE_MS = 4 * 60_000;

const NONE: ToolCallView[] = [];

interface ToolCallsOptions {
  live: boolean;
  /** From `signsOfCalls`. Empty: nothing in the conversation says that there are any, so the Mac is not asked. */
  signs: string;
  /** With which this device says yes. */
  credentialId: string | null;
}

export function useToolCalls(threadId: string | null, { live, signs, credentialId }: ToolCallsOptions): ToolCallsState {
  const [loaded, setLoaded] = useState<{ threadId: string; calls: ToolCallView[] } | null>(null);
  const latest = useRef({ threadId, live, credentialId });
  latest.current = { threadId, live, credentialId };
  /** Counts what was asked, so that an older answer never replaces a newer one. */
  const newest = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  const reload = useCallback(async () => {
    const { threadId: asked, live: canAsk } = latest.current;
    if (!asked || !canAsk) return;
    const count = (newest.current += 1);
    try {
      const calls = await connectionsApi.calls(asked);
      if (newest.current === count && latest.current.threadId === asked && Array.isArray(calls)) setLoaded({ threadId: asked, calls });
    } catch {
      // The next event, or coming back to the conversation, brings them up to date.
    }
  }, []);

  const reloadSoon = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void reload(), ASK_AGAIN_MS);
  }, [reload]);

  useEffect(() => {
    if (live && signs) reloadSoon();
    return () => window.clearTimeout(timer.current);
  }, [threadId, live, signs, credentialId, reloadSoon]);

  const calls = loaded && loaded.threadId === threadId ? loaded.calls : NONE;
  const isAsked = calls.some(isWaitingCall);
  useEffect(() => {
    if (!isAsked) return;
    const look = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    const again = window.setInterval(look, NEW_CHALLENGE_MS);
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', look);
    return () => {
      window.clearInterval(again);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('online', look);
    };
  }, [isAsked, reload]);

  const answer: AnswerCall = useCallback(
    async (call, given) => {
      const send = async (): Promise<AnswerResult | null> => {
        if (given.say === 'no') {
          const why = given.why?.trim();
          return connectionsApi.answer(call.id, { answer: 'no', ...(why ? { why } : {}) });
        }
        const { question } = call;
        const key = latest.current.credentialId;
        if (!question?.challenges || !key) return 'no_key';
        const proof = await sayYes(question.challenges[given.say], key);
        return proof && connectionsApi.answer(call.id, { answer: given.say, digest: question.digest, proof });
      };
      const result = await send();
      // Also after a "too old": the next tap needs something new to sign.
      if (result) await reload();
      return result;
    },
    [reload],
  );

  return { calls, reloadSoon, answer };
}
