import type { LibraryKind } from '../../src/shared/library.js';
import { MOCK_BANNER, cellText, table } from '../report.js';
import type { Way } from './cases.js';
import type { Result } from './judge.js';
import { scoreItems, type CaseResult, type Comparison, type ItemScore, type LibraryResults, type Tally } from './results.js';

const KIND_NAMES: Record<LibraryKind, string> = {
  role: 'Role',
  skill: 'Skill',
  workflow: 'Workflow',
  schedule: 'Scheduled task',
};
const WAY_NAMES: Record<Way, string> = {
  ours: 'With the library',
  plain: 'With a plain line',
  'all-in-one': 'One agent with all steps',
};
const RESULT_NAMES: Record<Result, string> = { win: 'won', tie: 'tie', loss: 'lost' };

const sayTally = ({ win, tie, loss, clear, open }: Tally): string =>
  `${win} / ${tie} / ${loss}${clear > 0 ? ` (${clear} clear)` : ''}${open > 0 ? `, ${open} without a verdict` : ''}`;

const sayGoodEnough = ({ goodEnough }: ItemScore): string =>
  goodEnough === null ? 'not known' : goodEnough ? 'yes' : 'no';

function sayComparison(comparison: Comparison | undefined): string {
  if (!comparison?.result) return comparison?.problem ?? '-';
  return `${RESULT_NAMES[comparison.result]}${comparison.clear ? ', clearly' : ''}`;
}

const reasons = ({ verdicts }: Comparison): string[] =>
  verdicts.map(({ first, winner, clear, reason }) => {
    const who = winner === 'tie' ? 'Tie' : `${WAY_NAMES[winner]}${clear ? ', clearly' : ''}`;
    return `${who} ("${WAY_NAMES[first]}" stood first): ${reason}`;
  });

function sayWay(one: CaseResult, way: Way): string {
  const played = one.ways.find((other) => other.way === way);
  if (!played) return '-';
  if (played.error) return `error: ${played.error.code}`;
  return played.problems?.length ? played.problems.join('; ') : 'passed';
}

function countsAsWarning({ mock, interrupted, settings }: LibraryResults): string[] {
  return [
    ...(mock ? [MOCK_BANNER] : []),
    ...(interrupted ? ['The run was stopped before all cases were played.'] : []),
    ...(settings.agent === settings.judge
      ? [`${settings.agent} compared its own answers, because nobody else was ready or chosen. Another judge is better.`]
      : []),
    ...(settings.small ? ['A small run: at most three cases of each item, compared in one order only.'] : []),
  ];
}

export function buildLibraryReport(results: LibraryResults): string {
  const { settings, cases, judgeModels } = results;
  const played = cases.filter(({ skipped }) => skipped === null);
  const skipped = cases.filter(({ skipped: reason }) => reason !== null);
  const models = [...new Set(played.flatMap(({ ways }) => ways.flatMap((way) => way.models)))];
  const scores = scoreItems(played);
  return [
    '# Library benchmark',
    ...countsAsWarning(results).map((warning) => `> ${warning}`),
    [
      `- Started ${results.startedAt}, finished ${results.finishedAt}`,
      `- One agent alone: ${settings.agent}${models.length > 0 ? ` (all models: ${models.join(', ')})` : ''}, quality ${settings.quality}`,
      `- Compared by ${settings.judge}${judgeModels.length > 0 ? ` (${judgeModels.join(', ')})` : ''}, quality deep`,
      `- Commit ${settings.serverCommit ?? 'unknown'}${settings.serverModified ? ', with changes that are not committed' : ''}`,
    ].join('\n'),
    '## Items',
    table(
      ['Item', 'Kind', 'Checks passed', 'Against a plain line: won / tie / lost', 'Against one agent with all steps', 'Good enough'],
      scores.map((score) => [
        score.title,
        KIND_NAMES[score.itemKind],
        `${score.checked}/${score.cases}`,
        sayTally(score.plain),
        score.allInOne ? sayTally(score.allInOne) : '-',
        sayGoodEnough(score),
      ]),
    ),
    '"Good enough" needs all checks, at least two wins and no more than one loss in five cases against the plain line. A workflow also has to win more often than it loses against one agent that gets all steps in one text. Three or four cases for each item are few: read the pairs in `pairs/` before you decide anything.',
    '## Cases',
    table(
      ['Item', 'Case', 'Checks', 'Checks of the plain answer', 'Against a plain line', 'Against one agent with all steps'],
      played.map((one) => [
        one.title,
        `${one.id} (${one.kind})`,
        cellText(sayWay(one, 'ours')),
        cellText(sayWay(one, 'plain')),
        cellText(sayComparison(one.comparisons.find(({ against }) => against === 'plain'))),
        cellText(sayComparison(one.comparisons.find(({ against }) => against === 'all-in-one'))),
      ]),
    ),
    ...(skipped.length > 0
      ? ['## Not played', table(['Item', 'Case', 'Why'], skipped.map((one) => [one.title, one.id, cellText(one.skipped!)]))]
      : []),
    '## How to read this',
    'The checks are done in code. Then another model compares two answers without knowing what made them, once in each order. When the order changes the verdict, it is a tie. The judge is not told what we think a good answer is.',
  ].join('\n\n');
}

const quote = (text: string): string => text.trim().split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');

/** What whoever answered knew besides the message. Without it nobody can say which answer fits better. */
function sayWhatElse({ task, files }: CaseResult): string[] {
  const earlier = (task?.earlier ?? []).map(({ title, text, from }) => ({
    title,
    text: text ?? `The answer to ${from}, each time from the same side.`,
  }));
  return [
    ...(task ? [task.now] : []),
    ...[...earlier, ...(task?.more ?? [])].map(({ title, text }) => `**${title}**\n\n${quote(text)}`),
    ...(files.length > 0 ? [`**Files:** ${files.map((file) => `\`${file}\``).join(', ')}`] : []),
  ];
}

/** Everything about one item, for a person who wants to judge for themselves. */
export function buildPairs(cases: readonly CaseResult[]): string {
  const [{ title, itemKind }] = cases as [CaseResult];
  return [
    `# ${title} (${KIND_NAMES[itemKind].toLowerCase()})`,
    ...cases.flatMap((one) => [
      `## ${one.id} (${one.kind})`,
      ...one.messages.map((message, i) => `**${one.messages.length > 1 ? `Message ${i + 1}` : 'Message'}**\n\n${quote(message)}`),
      ...sayWhatElse(one),
      `**What a good answer does:** ${one.good}`,
      ...(one.skipped ? [`Not played: ${one.skipped}`] : []),
      ...one.ways.flatMap((way) => [
        `### ${WAY_NAMES[way.way]}`,
        ...(way.way === 'plain' ? [one.plainLine ? `The line: ${one.plainLine}` : 'Only the message.'] : []),
        ...(way.error ? [`No whole answer: ${way.error.detail} (${way.error.code})`] : []),
        ...way.answers.map(quote),
        ...(way.problems ? [`Checks: ${way.problems.length > 0 ? way.problems.join('; ') : 'passed'}`] : []),
      ]),
      ...one.comparisons.flatMap((comparison) => [
        `### Compared with "${WAY_NAMES[comparison.against]}": ${sayComparison(comparison)}`,
        reasons(comparison).map((reason) => `- ${reason}`).join('\n'),
      ]),
    ]),
  ].filter(Boolean).join('\n\n');
}
