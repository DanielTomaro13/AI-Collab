import { useEffect, useRef } from 'react';
import type { AgentWork } from '../../../shared/workload.js';
import { jobDay, jobWords, weekWords } from '../../lib/ais.js';
import { FIRST_JOBS, MORE_JOBS, type JobsState } from '../../lib/use-jobs.js';

interface AiJobsProps {
  lately: JobsState;
  /** Its sum of the last seven days. */
  work: AgentWork | undefined;
  /** The Mac has said what everybody did. */
  isKnown: boolean;
  onOpenThread: (threadId: string, messageId?: string) => void;
  onOpenWork: () => void;
}

/** What it did lately, each with the way to its answer. */
export function AiJobs({ lately, work, isKnown, onOpenThread, onOpenWork }: AiJobsProps) {
  const { jobs, failed, load, canShowMore, showMore } = lately;
  const listRef = useRef<HTMLUListElement | null>(null);
  /** The button is gone after the tap, so the first of the new ones gets the focus. */
  const wantsMore = useRef(false);
  const count = jobs?.length ?? 0;
  useEffect(() => {
    if (!wantsMore.current || count <= FIRST_JOBS) return;
    wantsMore.current = false;
    listRef.current?.querySelectorAll('button')[FIRST_JOBS]?.focus({ preventScroll: true });
  }, [count]);

  return (
    <section className="settings-card" aria-label="What it did">
      <h3 className="card-heading">What it did</h3>
      {isKnown && <span className="option-card-desc">{weekWords(work)}</span>}
      {failed && (
        <div className="settings-row" role="status">
          <span className="option-card-desc">Could not load what it did.</span>
          <button type="button" className="pill-btn" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}
      {!jobs && !failed && <span className="option-card-desc">Loading…</span>}
      {count > 0 && (
        <ul ref={listRef} className="plain-list ai-rows">
          {jobs!.map((job) => (
            <li key={job.messageId}>
              <button type="button" className="ai-row ai-job" onClick={() => onOpenThread(job.threadId, job.messageId)}>
                <span className="ai-row-text">
                  <span className="ai-row-head">
                    <span className="option-card-title ai-job-title">{job.threadTitle.trim() || 'New conversation'}</span>
                    <span className="option-card-desc">{jobDay(job.startedAt)}</span>
                  </span>
                  <span className="option-card-desc">{jobWords(job)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {canShowMore && (
        <div>
          <button
            type="button"
            className="pill-btn"
            onClick={() => {
              wantsMore.current = true;
              showMore();
            }}
          >
            Show {MORE_JOBS}
          </button>
        </div>
      )}
      <div className="settings-row">
        <span className="option-card-desc">All of it, and everybody else</span>
        <button type="button" className="btn-secondary" onClick={onOpenWork}>
          Who does what
        </button>
      </div>
    </section>
  );
}
