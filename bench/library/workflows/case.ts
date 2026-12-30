/**
 * Test cases for the ready-made workflows. Each workflow has one JSON file with a few requests of
 * invented people. A workflow has two rivals: the request typed as it stands, and one agent that
 * gets all steps in one text (`allInOne`). It has to be better than both, because it costs more.
 * The checks are only what code can decide; which of two answers helps more is judged by reading.
 */
export interface Rota {
  /** Each day as it stands at the start of its line. */
  days: string[];
  people: string[];
  /** How many people a day needs, and how many days each of them takes. */
  size: number;
  each: number;
  /** Each day needs one person from each group, and they are not the same person. */
  groups: string[][];
  never: [string, string][];
  /** Comes only when one of the others is there. */
  onlyWith: Record<string, string[]>;
  away: Record<string, string[]>;
}

export interface Tournament {
  teams: string[];
  /** Teams that cannot play before this time. */
  notBefore: Record<string, string>;
  /** Two teams that can only be on at the same time in a game against each other. */
  sharedShirts: [string, string];
  /** This game is played in the last round. */
  last: [string, string];
  /** The most rounds that a team plays without a break. */
  inARow: number;
}

export interface WorkflowChecks {
  /** Patterns (ignoring upper and lower case) that have to be in the answer. */
  has?: string[];
  /** Patterns that must not be in the answer. */
  hasNot?: string[];
  /** The most words of the text itself, up to "Please check" or "Another way". */
  words?: number;
  rota?: Rota;
  tournament?: Tournament;
}

export interface WorkflowCase {
  id: string;
  /** usual: an ordinary wish. missing: something that is needed is not there. trap: easy to get wrong. */
  kind: 'usual' | 'missing' | 'trap';
  /** What the user sends, the same for the workflow and its rivals. */
  question: string;
  /** What a good answer does, for whoever compares two of them. */
  good: string;
  checks: WorkflowChecks;
}

export interface WorkflowCases {
  item: string;
  /** What a person would type in front of the request without the workflow. Empty: just the request. */
  plain: string;
  /** All steps in one text, for one agent. */
  allInOne: string;
  cases: WorkflowCase[];
}

const bare = (answer: string) => answer.replace(/[*_`]/g, '');

/** One different person for each group. */
function covered(groups: readonly string[][], free: readonly string[]): boolean {
  const [first, ...rest] = groups;
  if (!first) return true;
  return free.some((person) => first.includes(person) && covered(rest, free.filter((other) => other !== person)));
}

/** What is wrong with a rota whose lines read "6 February: name, name, name". */
export function rotaFaults(answer: string, rota: Rota): string[] {
  const lines = bare(answer)
    .split('\n')
    .map((line) => line.replace(/^[\s|-]+/, ''));
  const problems: string[] = [];
  const turns = new Map(rota.people.map((person) => [person, 0]));
  let before: string[] = [];
  for (const day of rota.days) {
    const line = lines.find((text) => new RegExp(`^${day}\\b`, 'i').test(text));
    if (!line) {
      problems.push(`${day} is not there`);
      before = [];
      continue;
    }
    const there = rota.people.filter((person) => new RegExp(`\\b${person}\\b`).test(line));
    if (there.length !== rota.size) problems.push(`${day}: ${there.length} people`);
    for (const person of there) {
      turns.set(person, (turns.get(person) ?? 0) + 1);
      if (rota.away[person]?.includes(day)) problems.push(`${day}: ${person} is away`);
      if (before.includes(person)) problems.push(`${day}: ${person} twice in a row`);
      const company = rota.onlyWith[person];
      if (company && !company.some((other) => there.includes(other))) {
        problems.push(`${day}: ${person} without ${company.join(' or ')}`);
      }
    }
    for (const [one, other] of rota.never) {
      if (there.includes(one) && there.includes(other)) problems.push(`${day}: ${one} with ${other}`);
    }
    if (!covered(rota.groups, there)) problems.push(`${day}: not everything is covered`);
    before = there;
  }
  for (const [person, count] of turns) {
    if (count !== rota.each) problems.push(`${person} ${count} times`);
  }
  return problems;
}

/** What is wrong with a timetable whose lines read "10:00 | Team - Team | Team - Team". */
export function tournamentFaults(answer: string, cup: Tournament): string[] {
  const problems: string[] = [];
  const rounds = bare(answer)
    .split('\n')
    .flatMap((line) => {
      const time = /^\s*(\d\d:\d\d)\s*\|/.exec(line)?.[1];
      if (!time) return [];
      const games = line
        .split('|')
        .slice(1)
        .map((game) => cup.teams.filter((team) => game.includes(team)))
        .filter((game) => game.length === 2);
      return [{ time, games, on: games.flat() }];
    });
  const has = (teams: readonly string[], pair: readonly string[]) => pair.every((team) => teams.includes(team));
  cup.teams.forEach((one, i) => {
    for (const other of cup.teams.slice(i + 1)) {
      const count = rounds.flatMap((round) => round.games).filter((game) => has(game, [one, other])).length;
      if (count !== 1) problems.push(`${one} - ${other} ${count} times`);
    }
    let row = 0;
    for (const { time, on } of rounds) {
      const games = on.filter((team) => team === one).length;
      row = games > 0 ? row + 1 : 0;
      if (row > cup.inARow) problems.push(`${time}: ${one} without a break`);
      if (games > 1) problems.push(`${time}: ${one} twice`);
      if (games > 0 && time < (cup.notBefore[one] ?? '')) problems.push(`${time}: too early for ${one}`);
    }
  });
  for (const { time, games, on } of rounds) {
    if (has(on, cup.sharedShirts) && !games.some((game) => has(game, cup.sharedShirts))) {
      problems.push(`${time}: ${cup.sharedShirts.join(' and ')} need the same shirts`);
    }
  }
  if (!rounds.at(-1)?.games.some((game) => has(game, cup.last))) {
    problems.push(`${cup.last.join(' - ')} is not in the last round`);
  }
  return problems;
}

/** Says in plain words what is wrong with an answer; an empty list means that it passes. */
export function checkWorkflowAnswer(answer: string, checks: WorkflowChecks): string[] {
  const problems: string[] = [];
  for (const pattern of checks.has ?? []) {
    if (!new RegExp(pattern, 'iu').test(answer)) problems.push(`missing: ${pattern}`);
  }
  for (const pattern of checks.hasNot ?? []) {
    const found = new RegExp(pattern, 'iu').exec(answer);
    if (found) problems.push(`must not be there: ${found[0]}`);
  }
  const text = bare(answer).split(/^[#\s-]*(?:please check|check before|another way)\b/im)[0] ?? '';
  const words = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  if (checks.words !== undefined && words > checks.words) problems.push(`${words} words, at most ${checks.words}`);
  if (checks.rota) problems.push(...rotaFaults(answer, checks.rota));
  if (checks.tournament) problems.push(...tournamentFaults(answer, checks.tournament));
  return problems;
}
