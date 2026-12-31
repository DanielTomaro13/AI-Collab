import { useEffect, useRef } from 'react';
import type { AccessLimitPatch, AccessOverview } from '../../../shared/access.js';
import type { LinkedId, ProfileRecord, ProviderHealth, ProviderId } from '../../../shared/types.js';
import type { UsageOverview } from '../../../shared/usage.js';
import { agentName } from '../../../shared/wording.js';
import { useSheet } from '../../lib/hooks.js';
import type { AisPage, AisSheetState } from '../../lib/use-ais-sheet.js';
import type { ConnectionsState } from '../../lib/use-connections.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { ChevronIcon, CloseIcon } from '../Icons.js';
import { MemoryOfAi } from '../memory/MemoryOfAi.js';
import { MemoryPage } from '../memory/MemoryPage.js';
import { AiList } from './AiList.js';

export interface AisSheetProps {
  sheet: AisSheetState;
  providers: ProviderHealth[];
  usage: UsageOverview | null;
  access: AccessOverview | null;
  accessFailed: boolean;
  /** What is connected, and how to allow an AI less of it. Null while nothing can be connected. */
  services: ConnectionsState | null;
  /** "About you" and the notes about projects. */
  profiles: ProfileRecord[];
  /** The open conversation. */
  threadId: string | null;
  /** The Mac can be reached. */
  online: boolean;
  /** Resolves to whether the Mac answered. */
  onCheckAgain: () => Promise<boolean>;
  onReconnect: (id: ProviderId) => Promise<void>;
  onSwitchLinked: (id: LinkedId, isOn: boolean) => Promise<void>;
  onRefreshUsage: () => Promise<void>;
  onChangeLimit: (id: ProviderId, patch: AccessLimitPatch) => Promise<void>;
  onReloadAccess: () => void;
  onOpenAboutYou: () => void;
  onOpenConnections: () => void;
  onOpenWork: () => void;
  onOpenThread: (threadId: string, messageId?: string) => void;
  onToast: Toast;
}

function titleOf(page: AisPage): string {
  if (page.at === 'ai') return agentName(page.id);
  return page.at === 'memory' ? 'Remembered' : 'Your AIs';
}

/** The one place for each AI: whether it can answer, how full it is, what it did, may use and remembers. */
export function AisSheet({ sheet, providers, threadId, onOpenAboutYou, onOpenThread }: AisSheetProps) {
  const { open, page, close } = sheet;
  const dialogRef = useSheet(open);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const place = page.at === 'ai' ? page.id : page.at;

  useEffect(() => {
    // Not a text field, which would bring up the keyboard of a phone.
    if (open) titleRef.current?.focus({ preventScroll: true });
  }, [open, place]);

  const isList = page.at === 'list';
  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog ais-sheet"
      aria-labelledby="ais-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) close();
      }}
    >
      <div className="sheet-header">
        {!isList && (
          <button type="button" className="icon-btn ais-back" aria-label="Back" onClick={sheet.back}>
            <ChevronIcon size={20} />
          </button>
        )}
        <h2 ref={titleRef} id="ais-sheet-title" className="sheet-title" tabIndex={-1}>
          {titleOf(page)}
        </h2>
        <button type="button" className="icon-btn" onClick={close} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      {!isList && (
        <div key={place} className="sheet-body">
          {page.at === 'ai' ? (
            <MemoryOfAi
              agent={page.id}
              threadId={threadId}
              providers={providers}
              onShowAll={sheet.showMemory}
              onOpenThread={onOpenThread}
            />
          ) : (
            <MemoryPage providers={providers} onOpenThread={onOpenThread} />
          )}
        </div>
      )}
      {/* It stays where it is while one of its pages is open, so that going back leads to the same place. */}
      <div className="sheet-body" hidden={!isList}>
        <AiList providers={providers} onShowAi={sheet.showAi} onShowMemory={sheet.showMemory} onOpenAboutYou={onOpenAboutYou} />
      </div>
    </dialog>
  );
}
