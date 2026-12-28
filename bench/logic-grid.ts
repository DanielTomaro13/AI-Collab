import type { Rng } from './rng.js';

/**
 * Seating puzzles. Every category (person, pet, drink, hat) is a permutation of the
 * seats, so the whole search space can be checked and uniqueness is proven, not
 * assumed.
 */
export interface GridCategory {
  label: string;
  values: string[];
}

export interface GridItem {
  category: number;
  value: number;
}

export type GridClue =
  | { type: 'same' | 'different' | 'left_of' | 'next_to' | 'directly_left_of'; a: GridItem; b: GridItem }
  | { type: 'at_seat' | 'not_at_seat'; a: GridItem; seat: number };

export interface GridPuzzle {
  categories: GridCategory[];
  seats: number;
  clues: GridClue[];
  /** solution[category][value] is the seat (0-based) holding that value. */
  solution: number[][];
}

export function permutations(n: number): number[][] {
  if (n === 0) return [[]];
  const out: number[][] = [];
  for (const rest of permutations(n - 1)) {
    for (let i = 0; i <= rest.length; i++) out.push([...rest.slice(0, i), n - 1, ...rest.slice(i)]);
  }
  return out;
}

export function clueHolds(clue: GridClue, seatOf: readonly (readonly number[])[]): boolean {
  const a = seatOf[clue.a.category]![clue.a.value]!;
  if ('seat' in clue) return clue.type === 'at_seat' ? a === clue.seat : a !== clue.seat;
  const b = seatOf[clue.b.category]![clue.b.value]!;
  switch (clue.type) {
    case 'same':
      return a === b;
    case 'different':
      return a !== b;
    case 'left_of':
      return a < b;
    case 'next_to':
      return Math.abs(a - b) === 1;
    case 'directly_left_of':
      return b - a === 1;
  }
}

function lastCategory(clue: GridClue): number {
  return 'b' in clue ? Math.max(clue.a.category, clue.b.category) : clue.a.category;
}

/** Exhaustive search, one category at a time; stops once `limit` solutions are found. */
export function solveGrid(
  puzzle: Pick<GridPuzzle, 'categories' | 'seats' | 'clues'>,
  limit = 2,
): number[][][] {
  const perms = permutations(puzzle.seats);
  const byStage = puzzle.categories.map((_, stage) =>
    puzzle.clues.filter((clue) => lastCategory(clue) === stage),
  );
  const found: number[][][] = [];
  const assigned: number[][] = [];
  const visit = (stage: number): void => {
    if (stage === puzzle.categories.length) {
      found.push(assigned.map((seats) => [...seats]));
      return;
    }
    for (const perm of perms) {
      assigned[stage] = perm;
      if (byStage[stage]!.every((clue) => clueHolds(clue, assigned))) visit(stage + 1);
      if (found.length >= limit) break;
    }
    assigned.length = stage;
  };
  visit(0);
  return found;
}

function describeItem(puzzle: Pick<GridPuzzle, 'categories'>, item: GridItem): string {
  const category = puzzle.categories[item.category]!;
  const value = category.values[item.value]!;
  if (category.label === 'person') return value;
  if (category.label === 'hat') return `the person in the ${value} hat`;
  return category.label === 'pet' ? `the ${value} owner` : `the ${value} drinker`;
}

export function describeClue(puzzle: Pick<GridPuzzle, 'categories'>, clue: GridClue): string {
  const a = describeItem(puzzle, clue.a);
  const subject = a.charAt(0).toUpperCase() + a.slice(1);
  if ('seat' in clue) {
    return `${subject} ${clue.type === 'at_seat' ? 'sits' : 'does not sit'} in seat ${clue.seat + 1}.`;
  }
  const b = describeItem(puzzle, clue.b);
  switch (clue.type) {
    case 'same':
      return `${subject} is the same person as ${b}.`;
    case 'different':
      return `${subject} is not the same person as ${b}.`;
    case 'left_of':
      return `${subject} sits somewhere to the left of ${b} (not necessarily next to them).`;
    case 'next_to':
      return `${subject} sits directly next to ${b}, on either side.`;
    case 'directly_left_of':
      return `${subject} sits directly to the left of ${b}.`;
  }
}

export function generateGrid(
  rng: Rng,
  categories: GridCategory[],
  clueTypes: readonly GridClue['type'][],
): GridPuzzle {
  const seats = categories[0]!.values.length;
  const order = Array.from({ length: seats }, (_, i) => i);
  const solution = categories.map(() => rng.shuffle(order));

  const items: GridItem[] = categories.flatMap((category, c) =>
    category.values.map((_, value) => ({ category: c, value })),
  );
  const candidates: GridClue[] = [];
  for (const type of clueTypes) {
    for (const a of items) {
      if (type === 'at_seat' || type === 'not_at_seat') {
        for (let seat = 0; seat < seats; seat++) candidates.push({ type, a, seat });
        continue;
      }
      for (const b of items) {
        const sameCategory = a.category === b.category;
        if (sameCategory && (a.value === b.value || type === 'same' || type === 'different')) continue;
        const symmetric = type === 'same' || type === 'different' || type === 'next_to';
        const ordered = a.category < b.category || (sameCategory && a.value < b.value);
        if (symmetric && !ordered) continue;
        candidates.push({ type, a, b });
      }
    }
  }

  const pool = rng.shuffle(candidates.filter((clue) => clueHolds(clue, solution)));
  const clues: GridClue[] = [];
  const isUnique = (subset: GridClue[]): boolean =>
    solveGrid({ categories, seats, clues: subset }).length === 1;
  for (const clue of pool) {
    clues.push(clue);
    if (clues.length >= seats && isUnique(clues)) break;
  }
  for (let i = clues.length - 1; i >= 0; i--) {
    const without = clues.filter((_, index) => index !== i);
    if (isUnique(without)) clues.splice(i, 1);
  }
  return { categories, seats, clues: rng.shuffle(clues), solution };
}
