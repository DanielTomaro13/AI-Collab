import { useEffect, useRef, type ReactNode } from 'react';
import type { ConnectionsOverview } from '../../../shared/connections.js';
import { LIBRARY_LIMITS, type LibraryEntry, type LibraryItem, type LibraryKind } from '../../../shared/library.js';
import { linkedOnes } from '../../../shared/linked.js';
import type { ProviderHealth } from '../../../shared/types.js';
import type { UsageOverview } from '../../../shared/usage.js';
import { generateIdempotencyKey } from '../../lib/api.js';
import { listByItself, listReadyProviders } from '../../lib/format.js';
import { useSheet } from '../../lib/hooks.js';
import { KIND_NAMES, completeItem, emptyItem } from '../../lib/library.js';
import { copyName } from '../../lib/saved-teams.js';
import type { LibraryState } from '../../lib/use-library.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { openItem, type EditedItem, type LibrarySheetState, type LibraryTab } from '../../lib/use-library-sheet.js';
import { castNow } from '../../lib/workflows.js';
import { TabStrip } from '../Choices.js';
import { ChevronIcon, CloseIcon } from '../Icons.js';
import { AboutItem } from './AboutItem.js';
import { ItemEditor } from './ItemEditor.js';
import { LibraryList } from './LibraryList.js';
import { MakeYourOwn } from './MakeYourOwn.js';

interface LibrarySheetProps {
  sheet: LibrarySheetState;
  library: LibraryState;
  providers: ProviderHealth[];
  usage: UsageOverview | null;
  /** What is connected and who may use it, once the Mac has said it. */
  connected?: ConnectionsOverview | null;
  /** The scheduled tasks that are set up, with their switches. */
  tasks?: ReactNode;
  onUse: (entry: LibraryEntry) => void;
  /** Puts an example into the message box. */
  onPutInBox: (text: string) => void;
  onNewSchedule: () => void;
  onTeams: () => void;
  onToast: Toast;
  /** The tab "Connections". Without it there are no tabs. */
  connections?: ReactNode;
}

const TABS: ReadonlyArray<{ value: LibraryTab; label: string }> = [
  { value: 'ready', label: 'Ready to go' },
  { value: 'connections', label: 'Connections' },
];

const isTyped = (edited: EditedItem | null) => Boolean(edited?.progress.typed);

/** The one place for everything that is ready to go, for what the owner makes of it, and for connections. */
export function LibrarySheet(props: LibrarySheetProps) {
  const { sheet, library, providers, usage, connected, tasks, onUse, onPutInBox, onNewSchedule, onTeams, onToast, connections } = props;
  const { open, tab, about, making, editing, close } = sheet;
  const { entries, notes, save, remove } = library;
  // The button in a notice, or the card that was tapped, may be gone by then.
  const dialogRef = useSheet(open, () => document.querySelector<HTMLElement>('.mode-pill-btn'));
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  /** What is on screen now. A reply of the Mac can come later than that. */
  const shownRef = useRef<EditedItem | null>(null);
  const latest = useRef({ sheet, onToast });
  latest.current = { sheet, onToast };

  const entry = about === null ? undefined : entries.find(({ item }) => item.id === about);
  const level = editing ? editing.key : making ? 'making' : (entry?.item.id ?? 'list');

  const offerBack = (left: EditedItem, typed: LibraryItem) =>
    latest.current.onToast(`${typed.title.trim() ? `“${typed.title.trim()}”` : 'What you wrote'} was not saved.`, {
      actionLabel: 'Put it back',
      durationMs: 8000,
      onAction: () => latest.current.sheet.edit(openItem(left, typed)),
    });

  useEffect(() => {
    const left = shownRef.current;
    shownRef.current = open ? editing : null;
    if (!left || left.key === shownRef.current?.key) return;
    // On its way to the Mac it may well be saved. `handleSave` knows when that is over.
    if (left.progress.typed && !left.progress.saving) offerBack(left, left.progress.typed);
  }, [open, editing]);

  // Another device deleted it. Without this, going back would first lead from nothing to the list.
  const isGone = about !== null && entries.length > 0 && !entry;
  useEffect(() => {
    if (open && isGone) latest.current.sheet.closeAbout();
  }, [open, isGone]);

  useEffect(() => {
    // Not a text field, which would bring up the keyboard of a phone.
    if (open) titleRef.current?.focus({ preventScroll: true });
  }, [open, level]);

  const ready = listByItself(providers);
  const now = entry && castNow(entry, providers, usage, connected);

  const handleSave = async (typed: LibraryItem, use: boolean): Promise<string | null> => {
    if (!editing) return null;
    const { basedOn, isNew, key, progress } = editing;
    const item = completeItem(typed);
    progress.saving = true;
    const result = await save(item.kind, item.id, { item, basedOn });
    progress.saving = false;
    // The owner may have left meanwhile, and whatever is on screen now has nothing to do with this.
    const isShown = shownRef.current?.key === key;
    if (!result.ok) {
      if (isShown) sheet.edit({ ...editing, basedOn: result.basedOn });
      else offerBack(editing, typed);
      return result.message;
    }
    progress.typed = null;
    onToast(isNew ? 'Saved. It stands at the top of the library, under “Mine”.' : 'Saved');
    if (!isShown) return null;
    sheet.endEdit(true);
    if (use) onUse(result.entry);
    return null;
  };

  const make = (kind: LibraryKind) => {
    if (kind === 'schedule') onNewSchedule();
    else sheet.edit(openItem({ item: emptyItem(kind, generateIdempotencyKey()), isNew: true }));
  };
  const copy = ({ item }: LibraryEntry) => {
    const taken = entries.filter((one) => one.item.kind === item.kind).map((one) => one.item.title);
    const twin = { ...item, id: generateIdempotencyKey(), title: copyName(item.title, taken) };
    sheet.edit(openItem({ item: twin, isNew: true }));
  };
  const useExample = (one: LibraryEntry) => {
    onUse(one);
    onPutInBox(one.item.example);
  };

  const title = editing
    ? editing.isNew
      ? `New ${KIND_NAMES[editing.item.kind].toLowerCase()}`
      : `Change ${editing.item.title}`
    : making
      ? 'Make your own'
      : (entry?.item.title ?? 'Library');
  const isList = !editing && !making && !entry;

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog library-sheet"
      aria-labelledby="library-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        // A tap next to the sheet must not throw away what was typed.
        if (e.target === dialogRef.current && !isTyped(editing)) close();
      }}
    >
      <div className="sheet-header">
        {!isList && (
          <button type="button" className="icon-btn library-back" aria-label="Back" onClick={sheet.back}>
            <ChevronIcon size={20} />
          </button>
        )}
        <h2 ref={titleRef} id="library-sheet-title" className="sheet-title" tabIndex={-1}>
          {title}
        </h2>
        <button type="button" className="icon-btn" onClick={close} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      {editing ? (
        <ItemEditor
          key={editing.key}
          edited={editing}
          ready={ready}
          linked={linkedOnes(listReadyProviders(providers))}
          maxText={Math.max(LIBRARY_LIMITS.own, editing.item.text.length)}
          onSave={handleSave}
          onCancel={sheet.back}
        />
      ) : making ? (
        <MakeYourOwn onMake={make} />
      ) : entry && now ? (
        <AboutItem
          key={entry.item.id}
          entry={entry}
          notes={notes}
          cast={now.cast}
          ready={now.agents}
          problem={now.problem}
          onUse={() => onUse(entry)}
          onExample={() => useExample(entry)}
          onEdit={() => sheet.edit(openItem({ item: entry.item, isNew: false, basedOn: entry.updatedAt ?? undefined }))}
          onCopy={() => copy(entry)}
          onRemove={() => {
            void remove(entry);
            if (entry.from === 'own') sheet.back();
          }}
          onKeepMine={() =>
            void save(entry.item.kind, entry.item.id, { item: entry.item, basedOn: entry.updatedAt ?? undefined }).then(
              (result) => !result.ok && onToast(result.message),
            )
          }
        />
      ) : null}

      {/* It stays where it is while one of its pages is open, so that going back leads to the same place. */}
      <div className={isList ? 'library-list' : 'library-list is-behind'}>
        {connections && (
          <div className="library-tabs">
            <TabStrip label="Library" tabs={TABS} value={tab} onChange={sheet.setTab} />
          </div>
        )}
        {connections && tab === 'connections' ? (
          <div className="sheet-body">{connections}</div>
        ) : (
          <LibraryList
            entries={entries}
            ready={ready}
            tasks={tasks}
            onUse={onUse}
            onAbout={({ item }) => sheet.openAbout(item.id)}
            onMake={sheet.make}
            onTeams={onTeams}
          />
        )}
      </div>
    </dialog>
  );
}
