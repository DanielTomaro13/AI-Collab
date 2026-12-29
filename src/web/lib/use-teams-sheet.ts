import { useState } from 'react';
import type { TeamSettings } from '../../shared/saved-teams.js';
import { generateIdempotencyKey } from './api.js';

/** A team while it is made or changed. */
export interface EditedTeam {
  id: string;
  team: TeamSettings;
  /** The saved version that is being changed; without one the team is new. */
  basedOn?: number;
  /** The conversation whose choices are saved as this team, or null when it has not begun yet. */
  conversation?: string | null;
  /** Different every time the editor opens, also for the same team. */
  key: string;
  /**
   * What happens in the editor. It stays with this team, so that what is typed is never taken for
   * the words of another one.
   */
  progress: {
    /** The team as it is in the editor, once it has words that are not saved anywhere. */
    typed: TeamSettings | null;
    /** On its way to the Mac, so nobody knows yet whether it is saved. */
    saving: boolean;
  };
}

/** Opens a team in the editor, which goes on with what was typed before when there is something. */
export function openTeam(
  team: Omit<EditedTeam, 'key' | 'progress'>,
  typed: TeamSettings | null = null,
): EditedTeam {
  return { ...team, key: generateIdempotencyKey(), progress: { typed, saving: false } };
}

export function newTeam(team: TeamSettings, typed: TeamSettings | null = null): EditedTeam {
  return openTeam({ id: generateIdempotencyKey(), team }, typed);
}

export interface TeamsSheetState {
  open: boolean;
  /** What is chosen in this conversation is being saved as a team, without seeing the list. */
  from: boolean;
  editing: EditedTeam | null;
  /** Opens the list, or the editor with a team to save. */
  show: (from?: TeamSettings) => void;
  edit: (team: EditedTeam | null) => void;
  /** Opens the editor again with a team that was left before it was saved. */
  putBack: (team: EditedTeam) => void;
  close: () => void;
  /** Going back leads from the editor to the list and from there to the conversation. */
  panels: Record<'teams' | 'team', { open: boolean; close: () => void }>;
}

export function useTeamsSheet(threadId: string | null): TeamsSheetState {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<EditedTeam | null>(null);
  // Put back in another conversation, the team has nothing to do with what is chosen there.
  const from = editing?.conversation !== undefined && editing.conversation === threadId;
  const close = () => setOpen(false);
  return {
    open,
    from,
    editing,
    show: (team) => {
      setEditing(team ? { ...newTeam(team), conversation: threadId } : null);
      setOpen(true);
    },
    edit: setEditing,
    putBack: (team) => {
      setEditing(team);
      setOpen(true);
    },
    close,
    panels: {
      teams: { open, close },
      team: { open: open && !from && editing !== null, close: () => setEditing(null) },
    },
  };
}
