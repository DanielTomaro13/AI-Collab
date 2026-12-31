import { useContext, useEffect, useState, type ReactNode } from 'react';
import type { ThreadRecord } from '../../shared/types.js';
import { useSheet } from '../lib/hooks.js';
import { WorkspaceHere } from '../lib/use-workspaces.js';
import { ArchiveIcon, CloseIcon, EditIcon, PinIcon, SaveIcon, TrashIcon } from './Icons.js';

interface ConversationMenuProps {
  open: boolean;
  thread: ThreadRecord | null;
  /** False while the Mac cannot be reached, because it keeps the conversations. */
  online: boolean;
  onClose: () => void;
  onRename: (title: string) => void;
  onPin: () => void;
  onSave: () => Promise<void>;
  onArchive: () => void;
  onDelete: () => void;
}

/** Everything that can be done with the open conversation as a whole. */
export function ConversationMenu({
  open,
  thread,
  online,
  onClose,
  onRename,
  onPin,
  onSave,
  onArchive,
  onDelete,
}: ConversationMenuProps) {
  const dialogRef = useSheet(open);
  const { overview: workspaces } = useContext(WorkspaceHere);
  const hasWorkspace = thread !== null && Boolean(workspaces?.machines.some(({ threadId }) => threadId === thread.id));
  const [newTitle, setNewTitle] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setNewTitle(null), [open]);

  const thenClose = (action: () => void) => () => {
    onClose();
    action();
  };

  const item = (icon: ReactNode, label: string, desc: string, onClick: () => void, busy = false) => (
    <button
      type="button"
      className="menu-item"
      disabled={!online || busy}
      onClick={onClick}
    >
      {icon}
      <span className="menu-item-text">
        <span className="option-card-title">{label}</span>
        {desc && <span className="option-card-desc">{desc}</span>}
      </span>
    </button>
  );

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="conversation-menu-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 className="sheet-title" id="conversation-menu-title">
          This conversation
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>
      <div className="sheet-body">
        {!online && (
          <p className="option-card-desc" role="status">
            Your conversations are kept on your Mac. This works again when your Mac can be reached.
          </p>
        )}
        {thread && newTitle !== null ? (
          <form
            className="menu-rename"
            onSubmit={(e) => {
              e.preventDefault();
              const title = newTitle.trim();
              onClose();
              if (title && title !== thread.title) onRename(title);
            }}
          >
            <input
              type="text"
              className="field-input"
              aria-label="New name"
              value={newTitle}
              maxLength={120}
              autoFocus
              onChange={(e) => setNewTitle(e.target.value)}
            />
            <button type="submit" className="btn-primary" disabled={!newTitle.trim() || !online}>
              Save
            </button>
          </form>
        ) : (
          thread && (
            <div className="menu-list">
              {item(<EditIcon size={18} />, 'Rename', '', () => setNewTitle(thread.title))}
              {!thread.archived &&
                item(
                  <PinIcon size={18} filled={thread.pinned} />,
                  thread.pinned ? 'Unpin' : 'Pin to the top of the list',
                  '',
                  thenClose(onPin),
                )}
              {item(
                <SaveIcon size={18} />,
                saving ? 'Saving…' : 'Save as a file',
                'A text with all questions, answers and sources',
                () => {
                  setSaving(true);
                  void onSave().finally(() => {
                    setSaving(false);
                    onClose();
                  });
                },
                saving,
              )}
              {item(
                <ArchiveIcon size={18} out={thread.archived} />,
                thread.archived ? 'Bring back' : 'Archive',
                thread.archived
                  ? 'Puts it back in the list'
                  : 'Out of the list, but kept. The search still finds it.',
                thenClose(onArchive),
              )}
              {item(<TrashIcon size={18} />, 'Delete', hasWorkspace ? 'With its workspace and everything in it' : '', thenClose(onDelete))}
            </div>
          )
        )}
      </div>
    </dialog>
  );
}
