import { useState, type ReactNode } from 'react';
import type { LibraryEntry } from '../../../shared/library.js';
import type { ProviderId } from '../../../shared/types.js';
import { SEARCH_FROM, describeRow, searchEntries, sectionsOf, type LibrarySection } from '../../lib/library.js';
import { ChevronIcon, InfoIcon, PlusIcon } from '../Icons.js';

interface LibraryListProps {
  entries: LibraryEntry[];
  /** Who can answer now. */
  ready: ProviderId[];
  /** What the owner has set up of the scheduled tasks. It stands above those that are ready to go. */
  tasks?: ReactNode;
  onUse: (entry: LibraryEntry) => void;
  onAbout: (entry: LibraryEntry) => void;
  onMake: () => void;
  onTeams: () => void;
}

interface EntryRowProps extends Pick<LibraryListProps, 'ready' | 'onUse' | 'onAbout'> {
  entry: LibraryEntry;
  section: LibrarySection;
}

function EntryRow({ entry, section, ready, onUse, onAbout }: EntryRowProps) {
  const { title, card } = entry.item;
  const small = describeRow(entry, ready, section);
  return (
    <li className="library-row">
      <button type="button" className="option-card" onClick={() => onUse(entry)}>
        <span className="option-card-title">{title}</span>
        <span className="option-card-desc">{card}</span>
        {small && <span className="library-row-small">{small}</span>}
      </button>
      <button type="button" className="icon-btn" aria-label={`About ${title}`} onClick={() => onAbout(entry)}>
        <InfoIcon />
      </button>
    </li>
  );
}

/** Everything that is ready to go, in one list. */
export function LibraryList({ entries, ready, tasks, onUse, onAbout, onMake, onTeams }: LibraryListProps) {
  const [query, setQuery] = useState('');
  const canSearch = entries.length >= SEARCH_FROM;
  // The field goes when the list gets short, and what stood in it must not hide anything then.
  const found = canSearch ? searchEntries(entries, query) : entries;
  return (
    <>
      <div className="sheet-body">
        {canSearch && (
          <input
            type="search"
            className="field-input"
            placeholder="Search"
            aria-label="Search the library"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        {canSearch && found.length === 0 && <p role="status">Nothing here has these words. Just ask for it.</p>}
        {sectionsOf(found).map((section) => (
          <section key={section.title} className="library-section" aria-label={section.title}>
            <h3 className="field-label">{section.title}</h3>
            {section.hint && <p className="option-card-desc">{section.hint}</p>}
            {section.kind === 'schedule' && tasks}
            <ul>
              {section.entries.map((entry) => (
                <EntryRow
                  key={`${entry.item.kind}/${entry.item.id}`}
                  entry={entry}
                  section={section}
                  ready={ready}
                  onUse={onUse}
                  onAbout={onAbout}
                />
              ))}
            </ul>
          </section>
        ))}
        <p className="library-honest">Replies, summaries, translations: just ask. Nothing ready-made does it better.</p>
        <button type="button" className="option-card library-teams" onClick={onTeams}>
          <span className="option-card-title">My teams</span>
          <ChevronIcon />
        </button>
      </div>
      <div className="sheet-footer">
        <button type="button" className="btn-secondary" onClick={onMake}>
          <PlusIcon />
          Make your own
        </button>
      </div>
    </>
  );
}
