import { useEffect, useRef } from 'react';
import type { AccessOverview } from '../../shared/access.js';
import { MAX_SAVED_TEAMS, type SavedTeam, type TeamSettings } from '../../shared/saved-teams.js';
import type { ProviderHealth } from '../../shared/types.js';
import { listAvailableAgents, listReadyProviders } from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { copyName, emptyTeam, pickSettings, teamIdeas } from '../lib/saved-teams.js';
import type { SavedTeams } from '../lib/use-saved-teams.js';
import { newTeam, type EditedTeam, type TeamsSheetState } from '../lib/use-teams-sheet.js';
import { CloseIcon, EditIcon, PlusIcon } from './Icons.js';
import { TeamCard } from './MyTeams.js';
import { TeamEditor } from './TeamEditor.js';

interface TeamsSheetProps extends SavedTeams {
  sheet: TeamsSheetState;
  chosenId: string | null;
  providers: ProviderHealth[];
  access: AccessOverview | null;
  onChoose: (team: SavedTeam) => void;
  onSaved: (team: SavedTeam, isNew: boolean) => void;
  /** A team was left before it was saved. `putBack` opens it again. */
  onLeft: (name: string, putBack: () => void) => void;
}

export function TeamsSheet({
  sheet: { open, from, editing, edit, putBack, close: onClose },
  teams,
  chosenId,
  providers,
  access,
  save,
  remove,
  onChoose,
  onSaved,
  onLeft,
}: TeamsSheetProps) {
  const dialogRef = useSheet(open);
  const draftRef = useRef<TeamSettings | null>(null);
  const shownRef = useRef<EditedTeam | null>(null);
  const latest = useRef({ onLeft, putBack });
  latest.current = { onLeft, putBack };
  useEffect(() => {
    const left = shownRef.current;
    const draft = draftRef.current;
    shownRef.current = open ? editing : null;
    if (!left || !draft || shownRef.current?.id === left.id) return;
    draftRef.current = null;
    latest.current.onLeft(draft.name, () => {
      draftRef.current = draft;
      latest.current.putBack({ ...left, team: draft });
    });
  }, [open, editing]);

  const full = teams.length >= MAX_SAVED_TEAMS;
  const ideas = teamIdeas(listAvailableAgents(providers)).filter(
    (idea) => !teams.some((team) => team.name === idea.name),
  );
  const known = editing ? teams.find((team) => team.id === editing.id) : undefined;

  const handleSave = async (team: TeamSettings): Promise<string | null> => {
    if (!editing) return null;
    const result = await save(editing.id, team, editing.basedOn);
    if (!result.ok) {
      edit({ ...editing, basedOn: result.basedOn });
      return result.message;
    }
    draftRef.current = null;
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
        if (e.target === dialogRef.current && !draftRef.current) onClose();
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
          draftRef={draftRef}
          onCancel={() => (from ? onClose() : edit(null))}
          onCopy={(team) => {
            draftRef.current = null;
            edit(newTeam({ ...team, name: copyName(team.name, teams.map((t) => t.name)) }));
          }}
          onDelete={() => {
            draftRef.current = null;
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
