import { useState } from 'react';
import type { LibraryItem } from '../../shared/library.js';
import { generateIdempotencyKey } from './api.js';

export type LibraryTab = 'ready' | 'connections';

/** A thing of the library while the owner writes it or changes its words. */
export interface EditedItem {
  item: LibraryItem;
  isNew: boolean;
  /** `updatedAt` of the version that is changed. */
  basedOn?: number;
  /** Different every time the editor opens, also for the same thing. */
  key: string;
  /** What happens in the editor. It stays with this thing, whatever is on screen by then. */
  progress: {
    /** As it is in the editor, once it has words that are not saved anywhere. */
    typed: LibraryItem | null;
    /** On its way to the Mac, so nobody knows yet whether it is saved. */
    saving: boolean;
  };
}

export function openItem(item: Omit<EditedItem, 'key' | 'progress'>, typed: LibraryItem | null = null): EditedItem {
  return { ...item, key: generateIdempotencyKey(), progress: { typed, saving: false } };
}

export interface LibrarySheetState {
  open: boolean;
  tab: LibraryTab;
  /** Id of the thing whose page is open in it. */
  about: string | null;
  /** The owner chooses what kind of thing to make. */
  making: boolean;
  editing: EditedItem | null;
  show: (tab?: LibraryTab) => void;
  /** Opens the tab "Connections" where this device is set up for a yes. */
  showYes: () => void;
  /** It was opened with `showYes`. */
  isForYes: boolean;
  /** Opens the sheet at the page of a thing. */
  showAbout: (id: string) => void;
  /** Goes on from the list to the page of a thing. */
  openAbout: (id: string) => void;
  closeAbout: () => void;
  make: () => void;
  edit: (item: EditedItem) => void;
  /** Ends the editor, and after something new was saved also the choice before it. */
  endEdit: (andMaking?: boolean) => void;
  /** One level up: from a page of it to the list. */
  back: () => void;
  setTab: (tab: LibraryTab) => void;
  close: () => void;
  /** Going back leads from one of them to the one before, and from the first to the conversation. */
  panels: Record<string, { open: boolean; close: () => void }>;
}

export function useLibrarySheet(): LibrarySheetState {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<LibraryTab>('ready');
  const [about, setAbout] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [editing, setEditing] = useState<EditedItem | null>(null);
  const [isForYes, setIsForYes] = useState(false);
  const begin = (at: { tab?: LibraryTab; about?: string; isForYes?: boolean }) => {
    setIsForYes(at.isForYes === true);
    setTab(at.tab ?? 'ready');
    setAbout(at.about ?? null);
    setMaking(false);
    setEditing(null);
    setOpen(true);
  };
  const close = () => setOpen(false);
  const closeAbout = () => setAbout(null);
  const endEdit = (andMaking = false) => {
    setEditing(null);
    if (andMaking) setMaking(false);
  };
  return {
    open,
    tab,
    about,
    making,
    editing,
    show: (next) => begin({ tab: next }),
    showYes: () => begin({ tab: 'connections', isForYes: true }),
    isForYes,
    showAbout: (id) => begin({ about: id }),
    openAbout: setAbout,
    closeAbout,
    make: () => setMaking(true),
    edit: (item) => {
      setOpen(true);
      setEditing(item);
    },
    endEdit,
    back: () => {
      if (editing) endEdit();
      else if (making) setMaking(false);
      else closeAbout();
    },
    setTab,
    close,
    panels: {
      library: { open, close },
      about: { open: open && about !== null, close: closeAbout },
      making: { open: open && making, close: () => setMaking(false) },
      item: { open: open && editing !== null, close: () => endEdit() },
    },
  };
}
