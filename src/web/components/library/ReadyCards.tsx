import type { AccessOverview } from '../../../shared/access.js';
import type { LibraryEntry } from '../../../shared/library.js';
import type { ProviderHealth } from '../../../shared/types.js';
import { listByItself } from '../../lib/format.js';
import { canHave } from '../../lib/library.js';
import { hasOnlyLinked } from '../../lib/linked.js';
import { suggest } from '../../lib/suggest.js';

interface ReadyCardsProps {
  entries: LibraryEntry[];
  providers: ProviderHealth[];
  access: AccessOverview | null;
  onUse: (entry: LibraryEntry) => void;
  onSeeAll: () => void;
  onOtherWays: () => void;
}

/** "Ready to go" in an empty conversation. It is only drawn when there are entries. */
export function ReadyCards({ entries, providers, access, onUse, onSeeAll, onOtherWays }: ReadyCardsProps) {
  const cards = suggest(entries, {
    time: new Date(),
    ready: listByItself(providers).length,
    can: (wish) => canHave(wish, access) && !hasOnlyLinked(providers),
  });
  return (
    <section className="ready-cards" aria-label="Ready to go">
      <div className="my-teams-head">
        <span className="field-label">Ready to go</span>
        <button type="button" className="btn-ghost" onClick={onSeeAll}>
          See all {entries.length}
        </button>
      </div>
      {cards.map((entry) => (
        <button key={`${entry.item.kind}/${entry.item.id}`} type="button" className="option-card" onClick={() => onUse(entry)}>
          <span className="option-card-title">{entry.item.title}</span>
          <span className="option-card-desc">{entry.item.card}</span>
        </button>
      ))}
      <button type="button" className="btn-ghost" onClick={onOtherWays}>
        Other ways to ask
      </button>
    </section>
  );
}
