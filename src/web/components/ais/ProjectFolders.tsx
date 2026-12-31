import type { AccessOverview } from '../../../shared/access.js';
import { ADD_FOLDER_COMMAND } from '../AccessSheet.js';
import { FolderIcon } from '../Icons.js';

const ALLOW_CHANGES_COMMAND = 'npm run projects -- changes <name> on';

export function AccessNotThere({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  if (!failed) return <span className="option-card-desc">Loading…</span>;
  return (
    <div className="settings-row" role="status">
      <span className="option-card-desc">Could not load what your AIs may use.</span>
      <button type="button" className="pill-btn" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** The folders on the Mac that a conversation can open. Only the Mac can add one. */
export function ProjectFolders({
  access,
  failed,
  onRetry,
}: {
  access: AccessOverview | null;
  failed: boolean;
  onRetry: () => void;
}) {
  return (
    <section className="settings-card" aria-label="Project folders">
      <h3 className="card-heading">Project folders</h3>
      {!access ? (
        <AccessNotThere failed={failed} onRetry={onRetry} />
      ) : access.projects.length === 0 ? (
        <span className="option-card-desc">No folders yet.</span>
      ) : (
        <ul className="plain-list">
          {access.projects.map((project) => (
            <li key={project.id} className="folder-row">
              <FolderIcon size={18} />
              <span className="option-card-title">{project.name}</span>
              <span className="option-card-desc">
                {!project.available
                  ? 'Not found on the Mac any more'
                  : project.changes
                    ? 'Changes can be suggested'
                    : 'Agents can only read it'}
              </span>
            </li>
          ))}
        </ul>
      )}
      <span className="option-card-desc">
        Add one on your Mac: <code>{ADD_FOLDER_COMMAND}</code>
        <br />
        Allow changes in one: <code>{ALLOW_CHANGES_COMMAND}</code>
      </span>
    </section>
  );
}
