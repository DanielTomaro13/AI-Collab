import { useCallback, useEffect, useMemo, useState } from 'react';

interface RunNotice {
  threadId: string;
  message: string;
}

/** Long enough to read two sentences. */
const NOTICE_MS = 6_000;
/** More of them would cover the conversation. */
const NOTICES_KEPT = 4;

/**
 * What a run says about how it goes on, such as who does the part of somebody else. It lies above the end of its
 * conversation for a moment. While an agent asks the owner something there it would lie on the question, so it waits
 * until that is over, and is then there for its whole time.
 */
export function useRunNotices(threadId: string | null, isAsked: boolean) {
  const [all, setAll] = useState<RunNotice[]>([]);
  const shown = useMemo(() => (isAsked ? [] : all.filter((one) => one.threadId === threadId)), [all, threadId, isAsked]);

  useEffect(() => {
    if (shown.length === 0) return;
    const timer = window.setTimeout(() => setAll((prev) => prev.filter((one) => !shown.includes(one))), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [shown]);

  /** Both the reply to a new message and the live events can bring the same notice. */
  const tell = useCallback((from: string, message: string) => {
    setAll((prev) => {
      const isThere = prev.some((one) => one.threadId === from && one.message === message);
      return isThere ? prev : [...prev, { threadId: from, message }].slice(-NOTICES_KEPT);
    });
  }, []);

  return { notices: shown.map(({ message }) => message), tell };
}
