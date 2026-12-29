import { useCallback, useEffect, useRef, useState } from 'react';
import type { SavedTeam, TeamSettings } from '../../shared/saved-teams.js';
import { ApiClientError, api } from './api.js';
import { loadCachedTeams, saveCachedTeams } from './offline-cache.js';
import { pickSettings } from './saved-teams.js';

/** How often to look for changes from another device while the teams are on screen. */
const LOOK_AGAIN_MS = 15_000;

export type SaveTeamResult =
  | { ok: true; team: SavedTeam }
  | {
      ok: false;
      message: string;
      /** What the next attempt builds on: the version that is there now, or none any more. */
      basedOn: number | undefined;
    };

export interface SavedTeams {
  teams: SavedTeam[];
  /** The list comes from the Mac. Before that, a team that is not in it may well be there. */
  loaded: boolean;
  save: (id: string, team: TeamSettings, basedOn?: number) => Promise<SaveTeamResult>;
  remove: (team: SavedTeam) => Promise<void>;
}

type Toast = (message: string, opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }) => void;

const isOffline = (err: unknown) => err instanceof ApiClientError && err.status === 0;

/** The owner's teams: from the Mac when it answers, otherwise as this device last saw them. */
export function useSavedTeams(opts: {
  /** The Mac can be asked. */
  live: boolean;
  /** This device may show what it has saved. */
  allowed: boolean;
  /** The teams are on screen. */
  shown: boolean;
  onToast: Toast;
}): SavedTeams {
  const { live, allowed, shown, onToast } = opts;
  const [teams, setTeams] = useState<SavedTeam[]>([]);
  const teamsRef = useRef(teams);
  teamsRef.current = teams;
  /** Counts up with every change, so that a list from before it is not shown any more. */
  const versionRef = useRef(0);
  const loadedRef = useRef(false);
  const [loaded, setLoaded] = useState(false);

  const show = useCallback((next: SavedTeam[]) => {
    versionRef.current += 1;
    teamsRef.current = next;
    setTeams(next);
    void saveCachedTeams(next);
  }, []);

  const refresh = useCallback(async (): Promise<SavedTeam[] | null> => {
    versionRef.current += 1;
    const version = versionRef.current;
    try {
      const list = await api.listTeams();
      if (version !== versionRef.current) return null;
      loadedRef.current = true;
      setLoaded(true);
      setTeams((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list));
      void saveCachedTeams(list);
      return list;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!allowed) {
      versionRef.current += 1;
      loadedRef.current = false;
      setLoaded(false);
      setTeams([]);
      return;
    }
    void loadCachedTeams().then((cached) => {
      if (!loadedRef.current && cached.length > 0) setTeams(cached);
    });
  }, [allowed]);

  useEffect(() => {
    if (!live) return;
    void refresh();
    const look = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = shown ? window.setInterval(look, LOOK_AGAIN_MS) : undefined;
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('online', look);
    };
  }, [live, shown, refresh]);

  const save = useCallback(
    async (id: string, team: TeamSettings, basedOn?: number): Promise<SaveTeamResult> => {
      try {
        const saved = await api.saveTeam(id, team, basedOn);
        const now = teamsRef.current;
        show(now.some((t) => t.id === id) ? now.map((t) => (t.id === id ? saved : t)) : [saved, ...now]);
        return { ok: true, team: saved };
      } catch (err) {
        if (isOffline(err)) {
          return {
            ok: false,
            basedOn,
            message: 'Your Mac is needed to save a team, and it cannot be reached. Try again later.',
          };
        }
        if (err instanceof ApiClientError && err.status === 404) {
          void refresh();
          return { ok: false, basedOn: undefined, message: `${err.message} Save again to keep it.` };
        }
        if (err instanceof ApiClientError && err.status === 409) {
          const now = (await refresh())?.find((t) => t.id === id);
          return {
            ok: false,
            basedOn: now?.updatedAt,
            message: `${err.message} Save again to keep yours, or close this to keep the other one.`,
          };
        }
        return {
          ok: false,
          basedOn,
          message: err instanceof ApiClientError ? err.message : 'Could not save that. Try again.',
        };
      }
    },
    [refresh, show],
  );

  const remove = useCallback(
    async (team: SavedTeam) => {
      const place = teamsRef.current.findIndex((t) => t.id === team.id);
      const without = () => teamsRef.current.filter((t) => t.id !== team.id);
      show(without());
      try {
        await api.deleteTeam(team.id);
      } catch (err) {
        // Only this one comes back. Another one may have been saved in the meantime.
        const others = without();
        show([...others.slice(0, place), team, ...others.slice(place)]);
        onToast(
          isOffline(err)
            ? 'Your Mac is needed to delete a team, and it cannot be reached.'
            : 'Could not delete that. Try again.',
        );
        return;
      }
      onToast(`Deleted "${team.name}"`, {
        durationMs: 6000,
        actionLabel: 'Undo',
        onAction: () => {
          void api
            .saveTeam(team.id, pickSettings(team))
            .then((back) => {
              show([back, ...without()]);
              onToast('It is back.');
            })
            .catch((err: unknown) =>
              onToast(err instanceof ApiClientError ? err.message : 'Could not bring it back.'),
            );
        },
      });
    },
    [onToast, show],
  );

  return { teams, loaded, save, remove };
}
