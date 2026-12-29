import type { ReactNode } from 'react';
import type { AccessOverview } from '../../shared/access.js';
import type { SavedTeam, TeamSettings, ThreadTeam } from '../../shared/saved-teams.js';
import { describeTeam, describeWho, sameTeam } from '../lib/saved-teams.js';
import { AgentMark } from './AgentMark.js';
import { PlusIcon } from './Icons.js';

export function TeamMarks({ team }: { team: Pick<TeamSettings, 'agents'> }) {
  return (
    <span className="team-marks">
      {team.agents.map((id) => (
        <AgentMark key={id} agentId={id} size={22} />
      ))}
    </span>
  );
}

interface TeamCardProps {
  team: TeamSettings;
  access: AccessOverview | null;
  active?: boolean;
  /** Also says who does what. */
  full?: boolean;
  onChoose: () => void;
}

export function TeamCard({ team, access, active, full, onChoose }: TeamCardProps) {
  return (
    <button
      type="button"
      aria-pressed={active ?? false}
      className={active ? 'option-card team-card active' : 'option-card team-card'}
      onClick={onChoose}
    >
      <TeamMarks team={team} />
      <span className="option-card-text">
        <span className="option-card-title">{team.name}</span>
        <span className="option-card-desc">{describeTeam(team, access)}</span>
        {full && <span className="option-card-desc team-card-who">{describeWho(team)}</span>}
      </span>
    </button>
  );
}

interface TeamStatusProps {
  /** The team as the conversation keeps it. */
  team: ThreadTeam;
  /** The team as it is saved now, if it is in the list. */
  saved: SavedTeam | null;
  /** It is known not to be there any more. */
  deleted: boolean;
  changed: boolean;
  onChoose: (team: ThreadTeam) => void;
  onLeave: () => void;
}

/** How the team of this conversation differs from the saved one, and the ways out of it. */
export function TeamStatus({ team, saved, deleted, changed, onChoose, onLeave }: TeamStatusProps) {
  const newer = saved !== null && !sameTeam(saved, { ...team, workspaceId: saved.workspaceId });
  return (
    <div className="team-status">
      <p className="option-card-desc" role="status">
        {changed
          ? `Changed for this conversation.${deleted ? '' : ` The team “${team.name}” stays as you saved it.`}`
          : newer
            ? `“${team.name}” was changed since. This conversation keeps the earlier version.`
            : deleted
              ? `This conversation uses “${team.name}”. The team was deleted, but it stays here.`
              : `This conversation uses “${team.name}”. What you change below counts only here.`}
      </p>
      <div className="turn-followups">
        {(changed || newer) && (
          <button type="button" className="pill-btn" onClick={() => onChoose(newer ? saved : team)}>
            {newer ? 'Use the new version' : 'Change back'}
          </button>
        )}
        <button type="button" className="pill-btn" onClick={onLeave}>
          Go on without it
        </button>
      </div>
    </div>
  );
}

interface MyTeamsProps {
  teams: SavedTeam[];
  chosenId: string | null;
  access: AccessOverview | null;
  /** How many fit here. The others are one tap away. */
  limit: number;
  onChoose: (team: SavedTeam) => void;
  onOpenAll: () => void;
  children?: ReactNode;
}

/** The teams the owner saved, last used first. */
export function MyTeams({ teams, chosenId, access, limit, onChoose, onOpenAll, children }: MyTeamsProps) {
  const chosen = teams.find((team) => team.id === chosenId);
  const inOrder =
    chosen && teams.indexOf(chosen) >= limit ? [chosen, ...teams.filter((t) => t !== chosen)] : teams;

  return (
    <section className="my-teams" aria-label="My teams">
      {(teams.length > 0 || children) && (
        <div className="my-teams-head">
          <span className="field-label">My teams</span>
          {teams.length > 0 && (
            <button type="button" className="btn-ghost" onClick={onOpenAll}>
              {teams.length > limit ? `All ${teams.length}` : 'Change'}
            </button>
          )}
        </div>
      )}
      {inOrder.slice(0, limit).map((team) => (
        <TeamCard
          key={team.id}
          team={team}
          access={access}
          active={team.id === chosenId}
          onChoose={() => onChoose(team)}
        />
      ))}
      {children}
      {teams.length === 0 && (
        <button type="button" className="option-card team-card" onClick={onOpenAll}>
          <PlusIcon />
          <span className="option-card-text">
            <span className="option-card-title">Make your own team</span>
            <span className="option-card-desc">Give each agent a job once. Then one tap starts it</span>
          </span>
        </button>
      )}
    </section>
  );
}
