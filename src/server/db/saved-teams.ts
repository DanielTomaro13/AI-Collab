import { AppError, ERROR_CODES } from '../../shared/errors.js';
import {
  MAX_SAVED_TEAMS,
  TeamSettingsSchema,
  ThreadTeamSchema,
  teamNameKey,
  type SavedTeam,
  type TeamSettings,
  type ThreadTeam,
} from '../../shared/saved-teams.js';
import type { DbClient } from './client.js';

interface TeamRow {
  id: string;
  team_json: string;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

function refuse(message: string, status: number): AppError {
  const code = status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR;
  return new AppError({ code, message, status, retryable: false });
}

function parseJson(text: string | null | undefined): unknown {
  try {
    return JSON.parse(text ?? 'null');
  } catch {
    return null;
  }
}

/** The team of a conversation, or null when there is none or it cannot be read any more. */
export function readThreadTeam(json: string | null | undefined): ThreadTeam | null {
  return ThreadTeamSchema.safeParse(parseJson(json)).data ?? null;
}

function toSavedTeam(row: TeamRow): SavedTeam | null {
  const team = TeamSettingsSchema.safeParse(parseJson(row.team_json)).data;
  if (!team) return null;
  return {
    ...team,
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  };
}

export class SavedTeamStore {
  constructor(private readonly db: DbClient) {}

  /** Last used first. A new team counts as used when it was made. */
  list(): SavedTeam[] {
    return this.db
      .all<TeamRow>(
        'SELECT * FROM saved_teams ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC, name_key',
      )
      .flatMap((row) => toSavedTeam(row) ?? []);
  }

  /**
   * Adds a team, or changes the version `basedOn`. Repeating a request that already arrived changes
   * nothing, and a change made on another device in between is never written over.
   */
  save(id: string, team: TeamSettings, basedOn?: number): SavedTeam {
    return this.db.transaction(() => {
      const row = this.db.get<TeamRow>('SELECT * FROM saved_teams WHERE id = ?', id);
      const json = JSON.stringify(team);
      if (row?.team_json === json) return toSavedTeam(row)!;
      if (row && row.updated_at !== basedOn) {
        throw refuse('This team was changed on another device in the meantime.', 409);
      }
      if (!row && basedOn !== undefined) {
        throw refuse('This team was deleted on another device.', 404);
      }
      this.assertNameIsFree(id, team.name);

      const now = Date.now();
      if (row) {
        this.db.run(
          'UPDATE saved_teams SET name_key = ?, team_json = ?, updated_at = ? WHERE id = ?',
          teamNameKey(team.name),
          json,
          Math.max(now, row.updated_at + 1),
          id,
        );
      } else {
        this.assertRoomForOneMore();
        this.db.run(
          'INSERT INTO saved_teams (id, name_key, team_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          id,
          teamNameKey(team.name),
          json,
          now,
          now,
        );
      }
      return toSavedTeam(this.db.get<TeamRow>('SELECT * FROM saved_teams WHERE id = ?', id)!)!;
    });
  }

  delete(id: string): boolean {
    return Number(this.db.run('DELETE FROM saved_teams WHERE id = ?', id).changes) > 0;
  }

  /** Remembers the team in the conversation; null when the owner goes on without one. */
  choose(threadId: string, team: ThreadTeam | null): void {
    this.db.run(
      'UPDATE threads SET team_json = ? WHERE id = ?',
      team ? JSON.stringify(team) : null,
      threadId,
    );
    if (team) this.db.run('UPDATE saved_teams SET last_used_at = ? WHERE id = ?', Date.now(), team.id);
  }

  private assertNameIsFree(id: string, name: string): void {
    const taken = this.db.get<TeamRow>(
      'SELECT * FROM saved_teams WHERE name_key = ? AND id <> ?',
      teamNameKey(name),
      id,
    );
    if (taken) {
      throw refuse(`You already have a team called "${toSavedTeam(taken)?.name ?? name}". Choose another name.`, 422);
    }
  }

  private assertRoomForOneMore(): void {
    const { n } = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM saved_teams')!;
    if (n >= MAX_SAVED_TEAMS) {
      throw refuse(`You can keep ${MAX_SAVED_TEAMS} teams. Delete one you do not need any more.`, 422);
    }
  }
}
