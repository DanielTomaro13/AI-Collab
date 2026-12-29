import { useState } from 'react';
import type { TeamSettings } from '../../shared/saved-teams.js';
import { generateIdempotencyKey } from './api.js';

/** A team while it is made or changed. */
export interface EditedTeam {
  id: string;
  team: TeamSettings;
  /** The saved version that is being changed; without one the team is new. */
  basedOn?: number;
}

export function newTeam(team: TeamSettings): EditedTeam {
  return { id: generateIdempotencyKey(), team };
}

export interface TeamsSheetState {
  open: boolean;
  /** What is chosen in the conversation, when that is saved as a team without seeing the list. */
  from: TeamSettings | null;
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

export function useTeamsSheet(): TeamsSheetState {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<TeamSettings | null>(null);
  const [editing, setEditing] = useState<EditedTeam | null>(null);
  const close = () => setOpen(false);
  return {
    open,
    from,
    editing,
    show: (team) => {
      setFrom(team ?? null);
      setEditing(team ? newTeam(team) : null);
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
