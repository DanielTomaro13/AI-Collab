import { DRAWING_CHECK_NOTE } from './svg.js';
import { SUITES, type SuiteId } from './types.js';
import type { ItemResult } from './runner.js';
import { median, overlaps, wilson, type Interval } from './stats.js';

export const MOCK_BANNER =
  'These results come from the built-in mock provider, not from a real model. The scores are meaningless.';
export const COST_LABEL = 'Estimated cost (USD)';
const COST_NOTE =
  'Estimated cost is the price the CLI reports for the same tokens on a paid API. A subscription is not charged this amount.';

const SUITE_TITLES: Record<SuiteId, string> = {
  pelican: 'Drawings (pelican)',
  exam: 'Exam',
  teamwork: 'Teamwork',
};

export interface BenchSettingsRecord {
  suites: string[];
  modes: string[];
  providers: Record<string, { transport: string; available: boolean; reason: string | null }>;
  runs: number;
  seed: string;
  limit: number | null;
  quality: string;
  concurrency: number;
  timeoutSeconds: number;
  /** Commit of the benchmarked server, and whether its source had uncommitted changes. */
  serverCommit: string | null;
  serverModified: boolean;
}

export interface BenchResults {
  version: 1;
  mock: boolean;
  interrupted: boolean;
  startedAt: string;
  finishedAt: string;
  settings: BenchSettingsRecord;
  callEstimate: { usual: number; max: number };
  items: ItemResult[];
}

export interface Score {
  row: string;
  passed: number;
  /** Judged answers: passed, wrong, or without a usable answer. */
  total: number;
  wrong: number;
  invalid: number;
  infra: number;
  skipped: number;
  interval: Interval | null;
}

export function score(row: string, items: readonly ItemResult[]): Score {
  const count = (outcome: ItemResult['outcome']): number => items.filter((i) => i.outcome === outcome).length;
  const passed = count('pass');
  const wrong = count('fail');
  const invalid = count('invalid');
  const total = passed + wrong + invalid;
  return { row, passed, total, wrong, invalid, infra: count('infra'), skipped: count('skipped'), interval: wilson(passed, total) };
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

const percent = (value: number): string => `${Math.round(value * 100)}%`;

export function formatScore(s: Score): string {
  return s.total === 0 ? 'none judged' : `${s.passed}/${s.total} (${percent(s.passed / s.total)})`;
}

export function formatInterval(interval: Interval | null): string {
  return interval ? `${percent(interval.low)} to ${percent(interval.high)}` : '-';
}

/** Names a difference only when the two 95% intervals do not overlap. */
export function compareScores(scores: readonly Score[]): string[] {
  const judged = scores.filter((s): s is Score & { interval: Interval } => s.interval !== null);
  if (judged.length < 2) return [];
  const clear: string[] = [];
  judged.forEach((a, i) => {
    for (const b of judged.slice(i + 1)) {
      if (overlaps(a.interval, b.interval)) continue;
      const [high, low] = a.passed / a.total > b.passed / b.total ? [a, b] : [b, a];
      clear.push(`${high.row} passed clearly more often than ${low.row} (${formatScore(high)} against ${formatScore(low)}).`);
    }
  });
  if (clear.length === 0) return ['No clear difference: all the 95% intervals overlap.'];
  return judged.length > 2 ? [...clear, 'Every pair not named here overlaps, so it shows no clear difference.'] : clear;
}

export function cellText(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const short = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return short.replace(/[\\|<>`*_[\]]/g, '\\$&');
}

export function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

function average(items: readonly ItemResult[], pick: (item: ItemResult) => number | null): number | null {
  const values = items.map(pick).filter((v): v is number => v !== null);
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function resultTable(items: readonly ItemResult[], passed = 'Passed', wrong = 'Wrong'): string {
  const rows = [...groupBy(items, (i) => i.row)].map(([row, own]) => {
    const s = score(row, own);
    const judged = own.filter((i) => ['pass', 'fail', 'invalid'].includes(i.outcome));
    const seconds = median(judged.flatMap((i) => (i.latencyMs === null ? [] : [i.latencyMs / 1000])));
    const messages = average(judged, (i) => i.modelMessages);
    const tokens = average(judged, (i) =>
      i.inputTokens === null && i.outputTokens === null ? null : (i.inputTokens ?? 0) + (i.outputTokens ?? 0),
    );
    const costs = own.flatMap((i) => (i.estimatedCostUsd === null ? [] : [i.estimatedCostUsd]));
    return [
      row,
      formatScore(s),
      formatInterval(s.interval),
      String(s.wrong),
      String(s.invalid),
      String(s.infra),
      String(s.skipped),
      seconds === null ? '-' : `${seconds.toFixed(1)} s`,
      messages === null ? '-' : messages.toFixed(1),
      tokens === null ? 'not reported' : String(Math.round(tokens)),
      costs.length === 0 ? 'not reported' : costs.reduce((a, b) => a + b, 0).toFixed(2),
    ];
  });
  return table(
    [
      'Entry', passed, '95% interval', wrong, 'No usable answer', 'Errors (not counted)', 'Skipped (not counted)',
      'Median time', 'Model messages per task', 'Tokens per task', COST_LABEL,
    ],
    rows,
  );
}

function breakdown(items: readonly ItemResult[], label: string, key: (item: ItemResult) => string): string {
  const groups = [...groupBy(items, key)].sort(([a], [b]) => a.localeCompare(b));
  const rows = [...groupBy(items, (i) => i.row)].map(([row, own]) => [
    row,
    ...groups.map(([name]) => {
      const s = score(row, own.filter((i) => key(i) === name));
      return s.total === 0 ? '-' : `${s.passed}/${s.total}`;
    }),
  ]);
  return table(['Entry', ...groups.map(([name]) => `${label}${name}`)], rows);
}

const TEAM_ENTRIES = ['auto', 'council', 'collaborate'];

/** Judged team answers that came about differently from what the mode promises. */
function teamNotes(items: readonly ItemResult[], ready: number): string[] {
  const judged = items.filter((i) => TEAM_ENTRIES.includes(i.entry) && ['pass', 'fail', 'invalid'].includes(i.outcome));
  return [...groupBy(judged, (i) => i.row)].flatMap(([row, own]) => {
    const degraded = own.filter((i) => i.degraded).length;
    const partial = row === 'auto' ? 0 : own.filter((i) => i.agentsUsed.length < ready).length;
    return [
      ...(degraded > 0
        ? [`- ${degraded} x ${row}: judged although a step failed or its output could not be used, and the app carried on`]
        : []),
      ...(partial > 0 ? [`- ${partial} x ${row}: judged although the plan gave work to only part of the team`] : []),
    ];
  });
}

function problems(items: readonly ItemResult[]): string[] {
  const lines: string[] = [];
  const missed = items.filter((i) => i.outcome === 'fail' || i.outcome === 'invalid');
  if (missed.length > 0) {
    lines.push('Not passed:', '');
    lines.push(
      table(
        ['Task', 'Entry', 'What was tested', 'Expected', 'Given', 'Why'],
        missed.map((i) => [i.taskId, i.row, cellText(i.title), cellText(i.expected ?? '-'), cellText(i.given ?? '-'), cellText(i.detail)]),
      ),
      '',
    );
  }
  const reasons = groupBy(
    items.filter((i) => i.outcome === 'infra' || i.outcome === 'skipped'),
    (i) => `${i.row}: ${i.outcome === 'infra' ? `error ${i.errorCode ?? ''}`.trim() : 'skipped'}, ${cellText(i.detail)}`,
  );
  if (reasons.size > 0) {
    lines.push('Not counted:', '', ...[...reasons].map(([reason, own]) => `- ${own.length} x ${reason}`), '');
  }
  return lines;
}

export function buildReport(results: BenchResults): string {
  const { settings, items, mock } = results;
  const lines: string[] = ['# AI-Collab benchmark', ''];
  if (mock) lines.push(`**${MOCK_BANNER}**`, '');
  if (results.interrupted) lines.push('**This run was stopped early, so the results are incomplete.**', '');
  lines.push(
    `- Started ${results.startedAt}, finished ${results.finishedAt}`,
    `- Server: commit ${settings.serverCommit ?? 'unknown'}${settings.serverModified ? ' with uncommitted changes' : ''}`,
    `- Seed \`${settings.seed}\`, ${settings.runs} ${settings.runs === 1 ? 'run' : 'runs'}, quality ${settings.quality}, ${settings.concurrency} at a time, limit ${settings.limit ?? 'none'}`,
    ...Object.entries(settings.providers).map(
      ([id, p]) => `- ${id}: ${p.available ? `used through ${p.transport}` : `skipped, ${cellText(p.reason ?? 'not ready')}`}`,
    ),
    '',
    'Passed counts the answers that could be judged. The interval is a 95% Wilson interval for that sample size: a small sample gives a wide one. ' +
      'Errors such as a reached quota, a timeout or a missing login are listed but never count as wrong answers.',
    COST_NOTE,
    'Tokens are input plus output as each CLI reports them. Some CLIs leave cached input out, so compare tokens only within one provider.',
    '',
  );

  for (const suite of SUITES) {
    const own = items.filter((i) => i.suite === suite);
    if (own.length === 0) continue;
    lines.push(`## ${SUITE_TITLES[suite]}`, '');
    if (suite === 'pelican') lines.push(`**${DRAWING_CHECK_NOTE}** Open \`drawings.html\` to see them side by side.`, '');
    if (suite === 'teamwork') lines.push('Each check measures something different, so they are never added up.', '');
    for (const [group, inGroup] of groupBy(own, (i) => i.group)) {
      if (suite === 'teamwork') lines.push(`### ${group}`, '');
      lines.push(suite === 'pelican' ? resultTable(inGroup, 'Valid file', 'Not valid') : resultTable(inGroup), '');
      if (suite === 'exam') {
        lines.push(breakdown(inGroup, 'Level ', (i) => String(i.level)), '', breakdown(inGroup, '', (i) => i.category ?? ''), '');
      }
      if (!mock && suite !== 'pelican') {
        const scores = [...groupBy(inGroup, (i) => i.row)].map(([row, list]) => score(row, list));
        const notes = compareScores(scores);
        if (notes.length > 0) lines.push(...notes.map((note) => `- ${note}`), '');
      }
    }
    const ready = Object.values(settings.providers).filter((p) => p.available).length;
    const notes = teamNotes(own, ready);
    if (notes.length > 0) lines.push('How teams worked:', '', ...notes, '');
    lines.push(...problems(own));
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Before/after comparison on the tasks that both runs judged for the same entry. */
export function buildComparison(before: BenchResults, after: BenchResults): string {
  const lines = ['# AI-Collab benchmark: before and after', ''];
  if (before.mock || after.mock) lines.push(`**${MOCK_BANNER}**`, '');
  const describe = (label: string, r: BenchResults): string =>
    `- ${label}: commit ${r.settings.serverCommit ?? 'unknown'}${r.settings.serverModified ? ' with uncommitted changes' : ''}, seed \`${r.settings.seed}\`, quality ${r.settings.quality}, ${r.startedAt}`;
  lines.push(describe('Before', before), describe('After', after), '');
  if (before.settings.seed !== after.settings.seed) {
    lines.push('**The seeds differ, so the questions differ too. Run both sides with the same --seed.**', '');
  }
  if (before.settings.quality !== after.settings.quality) lines.push('**The quality settings differ.**', '');

  const judged = (i: ItemResult): boolean => ['pass', 'fail', 'invalid'].includes(i.outcome);
  const keyOf = (i: ItemResult): string => `${i.taskId}\n${i.row}\n${i.prompt}`;
  const earlier = new Map(before.items.filter(judged).map((i) => [keyOf(i), i]));
  const pairs = after.items.filter(judged).flatMap((now) => {
    const then = earlier.get(keyOf(now));
    return then ? [{ then, now }] : [];
  });
  if (pairs.length === 0) return `${lines.join('\n')}The two runs have no judged task in common.\n`;

  const seconds = (items: ItemResult[]): string => {
    const value = median(items.flatMap((i) => (i.latencyMs === null ? [] : [i.latencyMs / 1000])));
    return value === null ? '-' : `${value.toFixed(1)} s`;
  };
  const rows = [...groupBy(pairs, ({ now }) => `${now.suite}\n${now.group}\n${now.row}`).values()].map((own) => {
    const then = score('before', own.map((p) => p.then));
    const now = score('after', own.map((p) => p.now));
    const clear = !overlaps(then.interval!, now.interval!);
    const better = now.passed > then.passed;
    return [
      own[0]!.now.group,
      own[0]!.now.row,
      `${formatScore(then)}, ${formatInterval(then.interval)}`,
      `${formatScore(now)}, ${formatInterval(now.interval)}`,
      String(own.filter((p) => p.then.outcome !== 'pass' && p.now.outcome === 'pass').length),
      String(own.filter((p) => p.then.outcome === 'pass' && p.now.outcome !== 'pass').length),
      before.mock || after.mock ? 'meaningless (mock)' : clear ? (better ? 'yes, better' : 'yes, worse') : 'no',
      `${seconds(own.map((p) => p.then))} / ${seconds(own.map((p) => p.now))}`,
    ];
  });
  lines.push(
    `Only the ${pairs.length} results judged in both runs are compared. Models answer differently each time, so a few changes in either direction are normal.`,
    '',
    table(['Check', 'Entry', 'Before', 'After', 'Newly passing', 'Newly failing', 'Clear difference', 'Median time before / after'], rows),
    '',
  );
  const changed = pairs.filter((p) => (p.then.outcome === 'pass') !== (p.now.outcome === 'pass'));
  if (changed.length > 0) {
    lines.push(
      'Changed results:',
      '',
      ...changed.map(({ then, now }) => `- ${now.taskId}, ${now.row}: ${then.outcome} before, ${now.outcome} after (${cellText(now.title)})`),
      '',
    );
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
