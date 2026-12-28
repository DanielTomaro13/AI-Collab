import { useEffect, useRef, useState } from 'react';
import type { AccessOverview } from '../../shared/access.js';
import { MAX_SAVED_TEAMS, type SavedTeam, type TeamSettings } from '../../shared/saved-teams.js';
import type { ProviderHealth } from '../../shared/types.js';
import { generateIdempotencyKey } from '../lib/api.js';
import { listAvailableAgents, listReadyProviders } from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { copyName, emptyTeam, pickSettings, teamIdeas } from '../lib/saved-teams.js';
import type { SavedTeams } from '../lib/use-saved-teams.js';
import { CloseIcon, EditIcon, PlusIcon } from './Icons.js';
import { TeamCard } from './MyTeams.js';
import { TeamEditor } from './TeamEditor.js';

interface Editing {
  id: string;
  team: TeamSettings;
  /** The saved version that is being changed; without one the team is new. */
  basedOn?: number;
}

interface TeamsSheetProps extends SavedTeams {
  open: boolean;
  /** What is chosen in the conversation, to be saved as a team. */
  from: TeamSettings | null;
  chosenId: string | null;
  providers: ProviderHealth[];
  access: AccessOverview | null;
  onChoose: (team: SavedTeam) => void;
  onSaved: (team: SavedTeam, isNew: boolean) => void;
  onClose: () => void;
}

const newTeam = (team: TeamSettings): Editing => ({ id: generateIdempotencyKey(), team });

export function TeamsSheet({
  open,
  from,
  teams,
  chosenId,
  providers,
  access,
  save,
  remove,
  onChoose,
  onSaved,
  onClose,
}: TeamsSheetProps) {
  const dialogRef = useSheet(open);
  const [editing, setEditing] = useState<Editing | null>(null);
  const dirtyRef = useRef(false);
  const edit = (next: Editing | null) => {
    dirtyRef.current = false;
    setEditing(next);
  };

  useEffect(() => {
    if (open) edit(from ? newTeam(from) : null);
  }, [open, from]);

  const full = teams.length >= MAX_SAVED_TEAMS;
  const ideas = teamIdeas(listAvailableAgents(providers)).filter(
    (idea) => !teams.some((team) => team.name === idea.name),
  );
  const known = editing ? teams.find((team) => team.id === editing.id) : undefined;

  const handleSave = async (team: TeamSettings): Promise<string | null> => {
    if (!editing) return null;
    const result = await save(editing.id, team, editing.basedOn);
    if (!result.ok) {
      setEditing((prev) => prev && { ...prev, basedOn: result.basedOn });
      return result.message;
    }
    onSaved(result.team, editing.basedOn === undefined);
    if (from) onClose();
    else edit(null);
    return null;
  };

  const title = !editing ? 'My teams' : editing.basedOn === undefined ? 'New team' : 'Change team';

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="teams-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // A tap next to the sheet must not throw away what was typed.
        if (e.target === dialogRef.current && !dirtyRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="teams-sheet-title" className="sheet-title">
          {title}
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      {editing ? (
        <TeamEditor
          key={editing.id}
          team={editing.team}
          isNew={editing.basedOn === undefined}
          providers={providers}
          access={access}
          onSave={handleSave}
          onDirty={() => {
            dirtyRef.current = true;
          }}
          onCancel={() => (from ? onClose() : edit(null))}
          onCopy={(team) =>
            edit(newTeam({ ...team, name: copyName(team.name, teams.map((t) => t.name)) }))
          }
          onDelete={() => {
            if (known) void remove(known);
            edit(null);
          }}
        />
      ) : (
        <>
          <div className="sheet-body">
            {teams.length === 0 && (
              <p className="option-card-desc">
                A team keeps who takes part, how they work and what each agent does. You make it once
                and start it with one tap, on every device.
              </p>
            )}
            {teams.map((team) => (
              <div key={team.id} className="team-row">
                <TeamCard
                  team={team}
                  access={access}
                  active={team.id === chosenId}
                  full
                  onChoose={() => onChoose(team)}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Change ${team.name}`}
                  onClick={() =>
                    edit({ id: team.id, team: pickSettings(team), basedOn: team.updatedAt })
                  }
                >
                  <EditIcon size={18} />
                </button>
              </div>
            ))}

            {ideas.length > 0 && teams.length < 3 && (
              <div className="field-group">
                <span className="field-label">Ideas to start from</span>
                {ideas.map((idea) => (
                  <TeamCard
                    key={idea.name}
                    team={idea}
                    access={access}
                    full
                    onChoose={() => edit(newTeam(idea))}
                  />
                ))}
              </div>
            )}
          </div>
          <div className="sheet-footer">
            {full && (
              <p className="option-card-desc team-problem">
                You have {MAX_SAVED_TEAMS} teams, which is the most. Delete one to make room.
              </p>
            )}
            <button
              type="button"
              className="btn-primary"
              disabled={full}
              onClick={() => edit(newTeam(emptyTeam(listReadyProviders(providers))))}
            >
              <PlusIcon />
              New team
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
