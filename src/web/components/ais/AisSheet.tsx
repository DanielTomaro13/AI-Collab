import { useContext, useEffect, useRef } from 'react';
import type { AccessLimitPatch, AccessOverview } from '../../../shared/access.js';
import type { LinkedId, ProfileRecord, ProviderHealth, ProviderId } from '../../../shared/types.js';
import type { UsageOverview } from '../../../shared/usage.js';
import { agentName } from '../../../shared/wording.js';
import { useSheet } from '../../lib/hooks.js';
import { fileNameOf } from '../../lib/machines.js';
import { placeOf, type AisPage, type AisSheetState } from '../../lib/use-ais-sheet.js';
import type { ConnectionsState } from '../../lib/use-connections.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { useWorkload } from '../../lib/use-workload.js';
import { WorkspaceHere } from '../../lib/use-workspaces.js';
import { BrokenPanel, ErrorBoundary } from '../ErrorBoundary.js';
import { ChevronIcon, CloseIcon } from '../Icons.js';
import { WorkspaceFiles } from '../machines/WorkspaceFiles.js';
import { WorkspaceList } from '../machines/WorkspaceList.js';
import { WorkspacePage } from '../machines/WorkspacePage.js';
import { MemoryPage } from '../memory/MemoryPage.js';
import { AiList } from './AiList.js';
import { AiPage } from './AiPage.js';

export interface AisSheetProps {
  sheet: AisSheetState;
  providers: ProviderHealth[];
  usage: UsageOverview | null;
  access: AccessOverview | null;
  accessFailed: boolean;
  /** What is connected, and how to allow an AI less of it. Null while nothing can be connected. */
  services: ConnectionsState | null;
  /** "About you" and the notes about projects. Null until the Mac has said them. */
  profiles: ProfileRecord[] | null;
  /** The open conversation. */
  threadId: string | null;
  /** Changes when a step starts or ends in that conversation. */
  change: string;
  /** The Mac can be reached. */
  online: boolean;
  /** Resolves to whether the Mac answered. */
  onCheckAgain: () => Promise<boolean>;
  onReconnect: (id: ProviderId) => Promise<void>;
  onSwitchLinked: (id: LinkedId, isOn: boolean) => Promise<void>;
  onRefreshUsage: () => Promise<void>;
  onChangeLimit: (id: ProviderId, patch: AccessLimitPatch) => Promise<void>;
  onReloadAccess: () => void;
  /** The notes about the owner and the projects, with a tap on one of the two. */
  onOpenNotes: (about: ProfileRecord['kind']) => void;
  onOpenConnections: () => void;
  /** A connection was taken away from an AI, and scheduled tasks may go by it. */
  onLowered: () => void;
  onOpenWork: () => void;
  onOpenThread: (threadId: string, messageId?: string) => void;
  onToast: Toast;
}

function titleOf(page: AisPage): string {
  switch (page.at) {
    case 'ai':
      return agentName(page.id);
    case 'memory':
      return 'Remembered';
    case 'machines':
      return 'Workspaces';
    case 'machine':
      return 'Workspace';
    case 'files':
      return page.path === '' ? 'Files' : fileNameOf(page.path);
    case 'list':
      return 'Your AIs';
  }
}

/** The one place for each AI: whether it can answer, how full it is, what it did, may use and remembers. */
export function AisSheet({ sheet, ...app }: AisSheetProps) {
  const { open, page, close } = sheet;
  const dialogRef = useSheet(open);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const place = placeOf(page);

  useEffect(() => {
    // Not a text field, which would bring up the keyboard of a phone.
    if (open) titleRef.current?.focus({ preventScroll: true });
  }, [open, place]);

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
        {page.at !== 'list' && (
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
      {open && <Pages {...app} sheet={sheet} />}
    </dialog>
  );
}

/** Every page stays where it is while another one lies on it, so that going back leads to the same place. */
function Pages({ sheet, ...app }: AisSheetProps) {
  const { online, providers, onOpenThread, onToast } = app;
  const { overview, act, onThread } = useContext(WorkspaceHere);
  const ofWorkspaces = { overview, act, online, onToast };
  const week = useWorkload('7', null, `${app.change}|${online}`, onToast);
  const top = placeOf(sheet.page);
  return (
    <>
      <div className="sheet-body" hidden={top !== 'list'}>
        <ErrorBoundary fallback={<BrokenPanel />}>
          <AiList {...app} week={week} onShowAi={sheet.showAi} onShowMemory={sheet.showMemory} onShowMachines={sheet.showMachines} />
        </ErrorBoundary>
      </div>
      {sheet.pages.map((page) => (
        <div key={placeOf(page)} className="sheet-body" hidden={placeOf(page) !== top}>
          <ErrorBoundary fallback={<BrokenPanel />}>
            {page.at === 'ai' && <AiPage {...app} agent={page.id} week={week} onShowMemory={sheet.showMemory} />}
            {page.at === 'memory' && <MemoryPage providers={providers} onOpenThread={onOpenThread} />}
            {page.at === 'machines' && <WorkspaceList {...ofWorkspaces} providers={providers} onOpen={sheet.showMachine} />}
            {page.at === 'machine' && (
              <WorkspacePage
                {...ofWorkspaces}
                id={page.id}
                isShown={placeOf(page) === top}
                onOpenFiles={(path) => sheet.showFiles(page.id, path)}
                onOpenThread={onOpenThread}
                onThread={onThread}
                onGone={sheet.back}
              />
            )}
            {page.at === 'files' && (
              <WorkspaceFiles {...ofWorkspaces} id={page.id} path={page.path} onOpenFiles={(path) => sheet.showFiles(page.id, path)} />
            )}
          </ErrorBoundary>
        </div>
      ))}
    </>
  );
}
