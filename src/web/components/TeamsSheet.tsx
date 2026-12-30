import { useEffect, useRef } from 'react';
import type { AccessOverview } from '../../shared/access.js';
import { MAX_SAVED_TEAMS, type SavedTeam, type TeamSettings } from '../../shared/saved-teams.js';
import { isBuiltIn, type ProviderHealth } from '../../shared/types.js';
import { listAvailableAgents, listByItself } from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { copyName, emptyTeam, pickSettings, teamIdeas } from '../lib/saved-teams.js';
import type { SavedTeams } from '../lib/use-saved-teams.js';
import { newTeam, openTeam, type EditedTeam, type TeamsSheetState } from '../lib/use-teams-sheet.js';
import { CloseIcon, EditIcon, PlusIcon } from './Icons.js';
import { TeamCard } from './MyTeams.js';
import { TeamEditor } from './TeamEditor.js';

interface TeamsSheetProps extends SavedTeams {
  sheet: TeamsSheetState;
  chosenId: string | null;
  providers: ProviderHealth[];
  access: AccessOverview | null;
  onChoose: (team: SavedTeam) => void;
  /** `from`: the choices of this conversation were saved, and the owner is still there. */
  onSaved: (team: SavedTeam, isNew: boolean, from: boolean) => void;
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
  // The button in a notice is gone once it was tapped.
  const dialogRef = useSheet(open, () => document.querySelector<HTMLElement>('.mode-pill-btn'));
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  /** What is on screen now. A reply of the Mac can come later than that. */
  const shownRef = useRef<EditedTeam | null>(null);
  const latest = useRef({ from, putBack, onSaved, onLeft });
  latest.current = { from, putBack, onSaved, onLeft };

  const offerBack = (left: EditedTeam, team: TeamSettings) =>
    latest.current.onLeft(team.name, () => latest.current.putBack(openTeam(left, team)));

  useEffect(() => {
    const left = shownRef.current;
    const shown = open ? editing : null;
    shownRef.current = shown;
    if (left?.key === shown?.key) return;
    // Not a text field, which would bring up the keyboard of a phone.
    if (open) titleRef.current?.focus({ preventScroll: true });
    // On its way to the Mac it may well be saved. `handleSave` knows when that is over.
    if (left?.progress.typed && !left.progress.saving) offerBack(left, left.progress.typed);
  }, [open, editing]);

  const full = teams.length >= MAX_SAVED_TEAMS;
  const ideas = teamIdeas(listAvailableAgents(providers).filter(isBuiltIn)).filter(
    (idea) => !teams.some((team) => team.name === idea.name),
  );
  const known = editing ? teams.find((team) => team.id === editing.id) : undefined;

  const handleSave = async (team: TeamSettings): Promise<string | null> => {
    if (!editing) return null;
    const { id, basedOn, key, progress } = editing;
    progress.saving = true;
    const result = await save(id, team, basedOn);
    progress.saving = false;
    // The owner may have left meanwhile, and whatever is on screen now has nothing to do with this.
    const isShown = shownRef.current?.key === key;
    if (!result.ok) {
      if (isShown) edit({ ...editing, basedOn: result.basedOn });
      else offerBack(editing, team);
      return result.message;
    }
    progress.typed = null;
    const asChosen = isShown && latest.current.from;
    latest.current.onSaved(result.team, basedOn === undefined, asChosen);
    if (asChosen) onClose();
    else if (isShown) edit(null);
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
        if (e.target === dialogRef.current && !editing?.progress.typed) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 ref={titleRef} id="teams-sheet-title" className="sheet-title" tabIndex={-1}>
          {title}
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      {editing ? (
        <TeamEditor
          key={editing.key}
          team={editing.team}
          isNew={editing.basedOn === undefined}
          providers={providers}
          access={access}
          onSave={handleSave}
          progress={editing.progress}
          onCancel={() => (from ? onClose() : edit(null))}
          onCopy={(team) => {
            const copy = { ...team, name: copyName(team.name, teams.map((t) => t.name)) };
            // What was typed goes along, so from now on it is the copy that can be lost.
            edit(newTeam(copy, editing.progress.typed && copy));
            editing.progress.typed = null;
          }}
          onDelete={() => {
            editing.progress.typed = null;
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
                    edit(openTeam({ id: team.id, team: pickSettings(team), basedOn: team.updatedAt }))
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
              onClick={() => edit(newTeam(emptyTeam(listByItself(providers))))}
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
