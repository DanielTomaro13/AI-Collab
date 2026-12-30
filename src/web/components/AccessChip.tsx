import type { ProjectSummary } from '../../shared/access.js';
import { describeChoices, mayChange, type ConversationChoices } from '../lib/access.js';
import { ChatIcon, EditIcon, FolderIcon, GlobeIcon, PlugIcon, WarningIcon } from './Icons.js';

interface AccessChipProps {
  choices: ConversationChoices;
  project: ProjectSummary | null;
  /** Names of the connected services that are on. Absent: none. */
  services?: string[];
  /** Something is switched on, but none of the agents that will answer can use it. */
  ineffective: boolean;
  loading?: boolean;
  onOpen: () => void;
}

/** Always says what agents may use in this conversation, and opens the place to change it. */
export function AccessChip({ choices, project, services = [], ineffective, loading, onOpen }: AccessChipProps) {
  const label = loading ? 'Loading…' : describeChoices(choices, project, services);
  const on = choices.webAccess || project !== null || services.length > 0;
  return (
    <button
      type="button"
      className={on ? 'access-chip on' : 'access-chip'}
      aria-haspopup="dialog"
      aria-label={`${label}. Change what agents can use${
        ineffective ? '. None of the chosen agents can use this right now' : ''
      }`}
      disabled={loading}
      onClick={onOpen}
    >
      {ineffective && <WarningIcon size={15} />}
      {!on && <ChatIcon size={15} />}
      {choices.webAccess && <GlobeIcon size={15} />}
      {project && (mayChange(choices, project) ? <EditIcon size={15} /> : <FolderIcon size={15} />)}
      {services.length > 0 && <PlugIcon size={15} />}
      <span className="access-chip-label">{label}</span>
    </button>
  );
}
