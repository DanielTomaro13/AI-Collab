import type { LibraryEntry, Wish } from '../../shared/library.js';

/** How many cards the empty conversation shows. */
const CARDS = 3;
const DAY_MS = 86_400_000;

/** What fits the hour, best first. */
function idsForHour(hour: number): string[] {
  if (hour >= 5 && hour < 11) return ['morning-briefing', 'editor'];
  if (hour >= 11 && hour < 16) return ['editor', 'complaint-with-a-deadline', 'read-before-you-sign'];
  if (hour >= 16 && hour < 21) return ['dinner-plan', 'learn-a-little'];
  return ['sounding-board', 'fresh-ideas'];
}

interface Now {
  time: Date;
  /** How many agents can answer. */
  ready: number;
  /** Whether a wish can come true: an agent may search the web, or there is a folder to choose. */
  can: (wish: Wish) => boolean;
}

/** The one used last, one that fits the hour, and one that was never used. */
export function suggest(entries: readonly LibraryEntry[], { time, ready, can }: Now): LibraryEntry[] {
  const fits = entries.filter(
    ({ item: { needs, minAgents = 1, group } }) =>
      // While nobody can answer at all, there is still something to look at.
      needs.every(can) && minAgents <= Math.max(ready, 1) && (group !== 'code' || can('folder')),
  );
  const [last] = fits.filter((entry) => entry.lastUsedAt !== null).sort((a, b) => b.lastUsedAt! - a.lastUsedAt!);
  const forHour = idsForHour(time.getHours())
    .map((id) => fits.find(({ item }) => item.id === id))
    .find((entry) => entry && entry !== last);
  const chosen = [last, forHour].filter((entry) => entry !== undefined);
  const fresh = fits.filter((entry) => !chosen.includes(entry) && entry.lastUsedAt === null);
  // Another one each day, in the time of the owner.
  const today = Math.floor((time.getTime() - time.getTimezoneOffset() * 60_000) / DAY_MS);
  for (let n = 0; chosen.length < CARDS && n < fresh.length; n += 1) {
    chosen.push(fresh[(today + n * Math.ceil(fresh.length / CARDS)) % fresh.length]!);
  }
  return [...new Set(chosen)];
}
