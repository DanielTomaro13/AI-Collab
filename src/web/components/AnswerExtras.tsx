import { useState } from 'react';
import { MAX_ACTIVITY_PER_MESSAGE, type Citation, type ToolActivity } from '../../shared/access.js';
import { summarizeActivity, toSafeLinks } from '../lib/access.js';
import { UsedCalls, useCallsOf } from './connections/UsedCalls.js';
import { BlockedIcon, ChevronIcon, EditIcon, FileIcon, GlobeIcon } from './Icons.js';

const SHOWN_SEARCHES = 3;
const SHOWN_SOURCES = 4;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What an agent searched, read or was refused while it answered. */
export function UsedList({ messageId, activity }: { messageId: string; activity: readonly ToolActivity[] | undefined }) {
  const { searches, files, changed, lookups, other, connections, problems } = summarizeActivity(activity);
  const { calls, unknown } = useCallsOf(messageId, connections);
  if ([searches, files, changed, lookups, other, calls, unknown, problems].every((list) => list.length === 0)) return null;
  // An answer keeps only so many entries, so there can have been more.
  const atLeast = (activity?.length ?? 0) >= MAX_ACTIVITY_PER_MESSAGE ? 'at least ' : '';

  return (
    <div className="used-list" role="group" aria-label="What this agent used">
      {searches.length > SHOWN_SEARCHES ? (
        <UsedDetails
          icon={<GlobeIcon size={14} />}
          summary={`Searched ${atLeast}${searches.length} times`}
          items={searches}
        />
      ) : (
        searches.length > 0 && (
          <p className="used-line">
            <GlobeIcon size={14} />
            <span>Searched: {searches.join(' · ')}</span>
          </p>
        )
      )}
      {files.length > 0 && (
        <UsedDetails
          icon={<FileIcon size={14} />}
          summary={`Read ${atLeast}${plural(files.length, 'file')}`}
          items={files}
        />
      )}
      {changed.length > 0 && (
        <UsedDetails
          icon={<EditIcon size={14} />}
          summary={`Changed ${atLeast}${plural(changed.length, 'file')} in the copy`}
          items={changed}
        />
      )}
      {lookups.length > 0 && (
        <UsedDetails
          icon={<FileIcon size={14} />}
          summary={`Looked through the folder ${atLeast}${plural(lookups.length, 'time')}`}
          items={lookups}
        />
      )}
      <UsedCalls calls={calls} unknown={unknown} />
      {other.length > 0 && (
        <p className="used-line">
          <span>Used: {other.join(', ')}</span>
        </p>
      )}
      {problems.map(({ text, outcome, note }, i) => (
        <p key={`${text}-${i}`} className="used-line refused">
          <BlockedIcon size={14} />
          <span>
            Tried to {text}. {note ?? (outcome === 'refused' ? 'This was not allowed.' : 'It did not work.')}
          </span>
        </p>
      ))}
    </div>
  );
}

function UsedDetails({
  icon,
  summary,
  items,
}: {
  icon: React.ReactNode;
  summary: string;
  items: string[];
}) {
  return (
    <details className="used-details">
      <summary>
        {icon}
        <span>{summary}</span>
        <ChevronIcon size={14} className="chevron" />
      </summary>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </details>
  );
}

/** Web pages an answer relied on. Nothing is loaded from them until one is tapped. */
export function SourceList({ citations }: { citations: readonly Citation[] | undefined }) {
  const [showAll, setShowAll] = useState(false);
  const links = toSafeLinks(citations);
  if (links.length === 0) return null;
  const shown = showAll ? links : links.slice(0, SHOWN_SOURCES);

  return (
    <section className="source-list" aria-label="Sources">
      <h4>Sources ({links.length})</h4>
      <ol>
        {shown.map((link) => (
          <li key={link.href}>
            <a href={link.href} target="_blank" rel="noopener noreferrer">
              <span className="source-title">{link.title}</span>
              {link.title !== link.host && <span className="source-host">{link.host}</span>}
            </a>
          </li>
        ))}
      </ol>
      {links.length > SHOWN_SOURCES && (
        <button
          type="button"
          className="btn-ghost"
          aria-expanded={showAll}
          onClick={() => setShowAll((v) => !v)}
        >
          {showAll ? 'Show fewer' : `Show all ${links.length}`}
        </button>
      )}
    </section>
  );
}
