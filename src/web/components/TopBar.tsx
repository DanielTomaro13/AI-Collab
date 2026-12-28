import type { ConnectionState } from '../lib/api.js';
import { BriefIcon, ChevronIcon, MenuIcon, PhoneQrIcon, SettingsIcon } from './Icons.js';
import { WorkButton, type WorkElsewhere } from './WorkButton.js';

interface TopBarProps {
  title: string;
  hasBrief: boolean;
  connectionState: ConnectionState;
  /** Agents at work in the open conversation. */
  agentsWorking: number;
  workElsewhere: WorkElsewhere;
  onOpenDrawer: () => void;
  /** Only when a conversation is open. */
  onOpenMenu?: () => void;
  onOpenBrief: () => void;
  onOpenWork: () => void;
  onOpenPhoneQr: () => void;
  onOpenSettings: () => void;
}

function getConnectionLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'reconnecting':
      return 'Reconnecting…';
    case 'offline':
      return 'Offline';
    case 'unreachable':
      return 'Mac unreachable';
  }
}

export function TopBar({
  title,
  hasBrief,
  connectionState,
  agentsWorking,
  workElsewhere,
  onOpenDrawer,
  onOpenMenu,
  onOpenBrief,
  onOpenWork,
  onOpenPhoneQr,
  onOpenSettings,
}: TopBarProps) {
  return (
    <header className="top-bar">
      <button
        type="button"
        className="icon-btn mobile-only"
        onClick={onOpenDrawer}
        aria-label="Open conversations"
      >
        <MenuIcon />
      </button>

      <div className="top-bar-title-wrap">
        <h1 className="top-bar-title">
          {onOpenMenu ? (
            <button
              type="button"
              className="top-bar-title-btn"
              aria-haspopup="dialog"
              title="Rename, save, archive or delete"
              onClick={onOpenMenu}
            >
              <span>{title}</span>
              <ChevronIcon size={14} />
            </button>
          ) : (
            title
          )}
        </h1>
        <div className="top-bar-meta">
          <span className="conn-pill" role="status" aria-live="polite">
            <span className={`conn-dot ${connectionState}`} />
            {getConnectionLabel(connectionState)}
          </span>
        </div>
      </div>

      <div className="top-bar-actions">
        <WorkButton working={agentsWorking} elsewhere={workElsewhere} onOpen={onOpenWork} />
        <button
          type="button"
          className={hasBrief ? 'pill-btn active' : 'pill-btn'}
          onClick={onOpenBrief}
          aria-label="Open Room Brief"
        >
          <BriefIcon />
          <span>Brief</span>
          {hasBrief && <span className="brief-dot" aria-hidden="true" />}
        </button>

        <button
          type="button"
          className="pill-btn desktop-only"
          onClick={onOpenPhoneQr}
          aria-label="Continue on your phone"
        >
          <PhoneQrIcon />
          <span>Phone</span>
        </button>

        <button
          type="button"
          className="icon-btn"
          onClick={onOpenSettings}
          aria-label="Open Settings"
        >
          <SettingsIcon />
        </button>
      </div>
    </header>
  );
}
