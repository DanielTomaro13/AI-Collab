import type { AdapterTurnRequest } from '../../shared/types.js';
import { currentRequest } from './mock-changes.js';
import { openTools, wishesTools } from './mock-tools.js';

/*
 * What the mock agents do in a workspace, so that all of it can be tried out without a real agent. The words of the message
 * decide: "make a price list", "try it out", "go on", "something slow", "a large file", "in the project". Anything else is only
 * answered.
 */

const SCRIPT = `import fs from 'node:fs';

const rows = [['Bread', 3.2], ['Rolls', 0.8], ['Cake', 2.4]];
const sum = rows.reduce((all, [, price]) => all + price, 1);

if (sum.toFixed(2) !== '6.40') {
  console.error(\`The sum is \${sum.toFixed(2)}, and it should be 6.40.\`);
  process.exit(1);
}
fs.mkdirSync('results', { recursive: true });
fs.writeFileSync('results/price-list.csv', rows.map((row) => row.join(';')).join('\\n') + '\\n');
const cells = rows.map(([name, price]) => \`<tr><td>\${name}</td><td>\${price.toFixed(2)}</td></tr>\`).join('\\n');
fs.writeFileSync('results/price-list.html', \`<!doctype html>\\n<title>Price list</title>\\n<table>\\n\${cells}\\n</table>\\n\`);
console.log(\`3 things, \${sum.toFixed(2)} in all.\`);
`;

const slowly = (lines: number): string => `for i in $(seq 1 ${lines}); do echo "Part $i of ${lines}"; sleep 1; done`;

type Work = [words: RegExp, does: (use: (tool: string, args: object) => Promise<string>) => Promise<string>];

/** The first whose words are in the message. */
const WORK: Work[] = [
  [/\bin (?:the|my|this) project\b/i, async (use) => {
    const seen = await use('workspace_run', { command: 'ls -d */', why: 'Looking for the project' });
    const folder = [...seen.matchAll(/^([\w.-]+)\/$/gm)].map(([, name]) => name!).find((name) => name !== 'from-you' && name !== 'results');
    if (!folder) return 'There is no project in the workspace.';
    const path = `${folder}/README.md`;
    const heading = /^.*?(# .+)$/m.exec(await use('workspace_read', { path, why: 'Reading what it is about' }))?.[1];
    if (heading) await use('workspace_change', { path, old: heading, new: `${heading}\n\nThe prices are in euros.`, why: 'Writing down the currency' });
    else await use('workspace_write', { path, text: '# About this project\n\nThe prices are in euros.\n', why: 'Writing down the currency' });
    const tried = await use('workspace_run', { command: `cd ${folder} && npm test`, why: 'Running the tests', wait: 30 });
    return `I wrote in **README.md** that the prices are in euros. ${tried.includes('Ended with 0') ? 'The tests passed.' : 'The tests did not pass.'}`;
  }],
  [/\btr(?:y|ied) (?:it|this|that)? ?out\b/i, async (use) => {
    const seen = await use('workspace_run', { command: 'ls -l results && node make-list.mjs', why: 'Trying it out' });
    if (!seen.includes('Ended with 0')) return 'There is nothing here yet that I could try out.';
    await use('workspace_read', { path: 'results/price-list.csv', why: 'Reading the finished list' });
    return 'I ran it, and it works: three things, 6.40 in all, and both files are there.\n\nOne thing is missing. The list does not say from which day the prices are.';
  }],
  [/\bslow\b|\blong time\b/i, async (use) => {
    const begun = await use('workspace_run', { command: slowly(40), why: 'Working on something slow', wait: 5 });
    const job = /, as job (\S+)\.$/m.exec(begun)?.[1];
    const ended = job ? await use('workspace_job', { job, do: 'wait', why: 'Waiting for it' }) : begun;
    return `It took a while. ${ended.includes('Part 40 of 40') ? 'All 40 parts are done.' : 'It is not finished.'}`;
  }],
  [/\blarge file\b/i, async (use) => {
    await use('workspace_run', { command: 'mkdir -p results && head -c 27000000 /dev/zero > results/film.mov && ls -l results', why: 'Writing the film' });
    return 'The film is finished. It is in film.mov.';
  }],
  [/\b(?:build|calculate|create|draw|go on|make|write)\b/i, async (use) => {
    await use('workspace_run', { command: 'ls -l from-you 2>/dev/null; node --version', why: 'Looking at what is there' });
    await use('workspace_write', { path: 'make-list.mjs', text: SCRIPT, why: 'Writing the program for the list' });
    const first = await use('workspace_run', { command: `${slowly(3)}; node make-list.mjs`, why: 'Making the list', wait: 30 });
    if (first.includes('should be 6.40')) {
      await use('workspace_change', { path: 'make-list.mjs', old: 'all + price, 1)', new: 'all + price, 0)', why: 'Correcting the sum' });
      await use('workspace_run', { command: 'node make-list.mjs', why: 'Making the list again' });
    }
    return [
      'The price list is finished. You find it in **price-list.html**, and as a table in **price-list.csv**.',
      'The sum was wrong at first. I corrected it and ran everything again: three things, 6.40 in all.',
      'I did not try how it looks on a phone.',
    ].join('\n\n');
  }],
];

/** What the agent says at the end, or null when the message asks for nothing that is done there. */
export async function workInWorkspace(req: AdapterTurnRequest): Promise<string | null> {
  if (!req.gateway || !req.access?.machine || wishesTools(req)) return null;
  const request = currentRequest(req.prompt);
  const work = WORK.find(([words]) => words.test(request));
  if (!work) return null;
  const call = await openTools(req.gateway, req.signal);
  return work[1]((tool, args) => call(tool, JSON.stringify(args)));
}
