import { useState } from 'react';

export type LibraryTab = 'ready' | 'connections';

export interface LibrarySheetState {
  open: boolean;
  tab: LibraryTab;
  /** Id of the thing whose page is open in it. */
  about: string | null;
  show: (tab?: LibraryTab) => void;
  showAbout: (id: string) => void;
  setTab: (tab: LibraryTab) => void;
  close: () => void;
  /** Going back leads from one of them to the one before, and from the first to the conversation. */
  panels: Record<string, { open: boolean; close: () => void }>;
}

export function useLibrarySheet(): LibrarySheetState {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<LibraryTab>('ready');
  const [about, setAbout] = useState<string | null>(null);
  const close = () => setOpen(false);
  return {
    open,
    tab,
    about,
    show: (next = 'ready') => {
      setTab(next);
      setAbout(null);
      setOpen(true);
    },
    showAbout: (id) => {
      setTab('ready');
      setAbout(id);
      setOpen(true);
    },
    setTab,
    close,
    panels: {
      library: { open, close },
      about: { open: open && about !== null, close: () => setAbout(null) },
    },
  };
}
