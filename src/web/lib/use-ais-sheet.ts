import { useMemo, useState } from 'react';
import type { ProviderId } from '../../shared/types.js';

/** A page of the sheet "Your AIs". Another kind of page is one more line here and one in `AisSheet`. */
export type AisPage =
  | { at: 'list' }
  | { at: 'ai'; id: ProviderId }
  | { at: 'memory' }
  | { at: 'machines' }
  | { at: 'machine'; id: string }
  /** A folder or a file in a workspace. */
  | { at: 'files'; id: string; path: string };

const LIST: AisPage = { at: 'list' };

export interface AisSheetState {
  open: boolean;
  /** The page on screen. The list while the sheet is closed. */
  page: AisPage;
  /** The pages behind it and itself, from the one that lies on the list. Empty at the list. */
  pages: readonly AisPage[];
  /** Opens the sheet at the list. */
  show: () => void;
  /** Goes to the page of one AI, from inside and from outside. Then the list lies behind it. */
  showAi: (id: ProviderId) => void;
  /** Goes to the page "Remembered", from inside and from outside. */
  showMemory: () => void;
  /** Goes to the list of workspaces, from inside and from outside. */
  showMachines: () => void;
  /** Goes to the page of one workspace. From outside the list of all lies behind it. */
  showMachine: (id: string) => void;
  showFiles: (id: string, path: string) => void;
  /** To the page before. */
  back: () => void;
  close: () => void;
  /** Each page is a step in the history: going back leads to the one before, and from the list to the conversation. */
  panels: Record<string, { open: boolean; close: () => void }>;
}

/** Names a page. Two with the same name are the same page. */
export function placeOf(page: AisPage): string {
  switch (page.at) {
    case 'ai':
      return page.id;
    case 'machine':
      return `machine ${page.id}`;
    case 'files':
      return `files ${page.id} ${page.path}`;
    default:
      return page.at;
  }
}

/** A page that lies behind already is gone back to, so that going back never leads in a circle. */
function goTo(pages: readonly AisPage[], page: AisPage): AisPage[] {
  const behind = pages.length > 0 ? pages : [LIST];
  const at = behind.findIndex((one) => placeOf(one) === placeOf(page));
  return at < 0 ? [...behind, page] : behind.slice(0, at + 1);
}

export function useAisSheet(): AisSheetState {
  /** From the list to the one on screen. Empty while the sheet is closed. */
  const [pages, setPages] = useState<AisPage[]>([]);

  // They stay the same, because every mark and name in the conversation has one of them.
  const acts = useMemo(
    () => ({
      show: () => setPages([LIST]),
      showAi: (id: ProviderId) => setPages((now) => goTo(now, { at: 'ai', id })),
      showMemory: () => setPages((now) => goTo(now, { at: 'memory' })),
      showMachines: () => setPages((now) => goTo(now, { at: 'machines' })),
      showMachine: (id: string) => setPages((now) => goTo(now.length > 0 ? now : [LIST, { at: 'machines' }], { at: 'machine', id })),
      showFiles: (id: string, path: string) => setPages((now) => goTo(now, { at: 'files', id, path })),
      back: () => setPages((now) => (now.length > 1 ? now.slice(0, -1) : now)),
      close: () => setPages([]),
    }),
    [],
  );

  return useMemo(
    () => ({
      ...acts,
      open: pages.length > 0,
      page: pages.at(-1) ?? LIST,
      pages: pages.slice(1),
      panels: Object.fromEntries([
        // Always there, so that the sheet has its place among the others.
        ['ais', { open: pages.length > 0, close: acts.close }],
        ...pages
          .slice(1)
          .map((_, i) => [`ais${i + 1}`, { open: true, close: () => setPages((now) => now.slice(0, i + 1)) }]),
      ]),
    }),
    [acts, pages],
  );
}
