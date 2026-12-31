import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProviderId } from '../../shared/types.js';
import type { AgentJob } from '../../shared/workload.js';
import { api } from './api.js';

export const FIRST_JOBS = 5;
export const MORE_JOBS = 20;

export interface JobsState {
  /** Newest first. Null until the Mac has said it. */
  jobs: AgentJob[] | null;
  /** The Mac was asked and did not answer. */
  failed: boolean;
  load: () => Promise<void>;
  canShowMore: boolean;
  showMore: () => void;
}

/**
 * What it did lately. `sign` changes whenever it began or finished something, and then the Mac is asked again. Null until
 * that is known.
 */
export function useJobs(agent: ProviderId, sign: string | null, online: boolean): JobsState {
  const [limit, setLimit] = useState<typeof FIRST_JOBS | typeof MORE_JOBS>(FIRST_JOBS);
  const [jobs, setJobs] = useState<AgentJob[] | null>(null);
  const [failed, setFailed] = useState(false);
  const newest = useRef(0);
  const load = useCallback(async () => {
    const request = (newest.current += 1);
    try {
      const list = await api.getAgentJobs(agent, limit);
      if (request !== newest.current) return;
      setJobs(list);
      setFailed(false);
    } catch {
      if (request === newest.current) setFailed(true);
    }
  }, [agent, limit]);
  useEffect(() => {
    if (online) void load();
    return () => {
      newest.current += 1;
    };
  }, [load, online]);
  const seen = useRef(sign);
  useEffect(() => {
    const before = seen.current;
    seen.current = sign;
    if (online && before !== null && sign !== null && before !== sign) void load();
  }, [load, online, sign]);
  return {
    jobs,
    failed,
    load,
    canShowMore: limit === FIRST_JOBS && jobs?.length === FIRST_JOBS,
    showMore: () => setLimit(MORE_JOBS),
  };
}
