import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCommand } from '../bench/cli.js';
import { loadCases, waysOf, type LibraryCase } from '../bench/library/cases.js';
import { DAY_MS, dayOf, fillAllDates, fillDates } from '../bench/library/dates.js';
import { decide, judgePrompt, readVerdict, type Verdict } from '../bench/library/judge.js';
import { buildLibraryReport, buildPairs } from '../bench/library/report.js';
import { scoreItems, type CaseResult, type LibraryResults } from '../bench/library/results.js';
import { MEASURED, planCalls } from '../bench/library/run.js';
import { checkTaskAnswer } from '../bench/library/tasks/case.js';
import { describeCheckout, REPO_DIR, resolveBenchSettings, startBenchServer } from '../bench/server.js';
import { readShipped } from '../src/server/library/shipped.js';
import { scanForSecrets } from '../src/server/hooks/secret-guard.js';
import { benchHarness, E2E_TIMEOUT_MS } from './bench-harness.js';

const libraryDir = path.join(REPO_DIR, 'library');
const on = (date: string) => Date.parse(date);
const casesOn = (date: string, items: string[] = [], small = false) => loadCases({ items, small, today: on(date), libraryDir });
const named = ({ item, id }: LibraryCase) => `${item.id}/${id}`;

describe('dates that follow the day of the run', () => {
  it.each([
    ['{{0|full}}', 'Wednesday 30 December 2026', 'Sunday 18 July 2027'],
    ['{{-37}} or {{-37|us}}', '23 November or November 23', '11 June or June 11'],
    ['{{+14|dated}}', '13 January 2027', '1 August 2027'],
    ['{{mon+0|named}} to {{sun+0|named}}', 'Monday 28 December to Sunday 3 January', 'Monday 12 July to Sunday 18 July'],
    ['{{thu+2|named}}', 'Thursday 14 January', 'Thursday 29 July'],
    ['{{tue+2|iso}}', '2027-01-12', '2027-07-27'],
    ['{{1 February|de}}', '1. Februar 2027', '1. Februar 2028'],
    ['{{Saturday 12 June|full}}, {{Sunday 13 June}}', 'Saturday 12 June 2027, 13 June', 'Saturday 10 June 2028, 11 June'],
    ['{{15 May|year}}, {{15 May|year-70}}', '2027, 1957', '2028, 1958'],
    ['{question} {{+1}} \\d{1,2}', '{question} 31 December \\d{1,2}', '{question} 19 July \\d{1,2}'],
  ])('%s', (text, winter, summer) => {
    expect(fillDates(text, on('2026-12-30'))).toBe(winter);
    expect(fillDates(text, on('2027-07-18'))).toBe(summer);
  });

  it('finds any of several days in the ways they are written', () => {
    const pattern = new RegExp(fillDates('{{+2..+35}}', on('2026-12-30')), 'iu');
    for (const text of ['by 1 January.', 'until January 13th, 2027', 'the 3rd of February']) expect(text).toMatch(pattern);
    for (const text of ['on 31 December', '4 February', 'January 2027', 'on 14 March']) expect(text).not.toMatch(pattern);
  });

  it('goes into every text of a case, and a date nobody knows is an error', () => {
    const filled = fillAllDates({ a: ['{{0}}', { b: '{{+1}}' }], c: 3, d: true, e: null }, on('2026-12-30'));
    expect(filled).toEqual({ a: ['30 December', { b: '31 December' }], c: 3, d: true, e: null });
    for (const text of ['{{soon}}', '{{0|short}}', '{{Someday 12 June}}', '{{xyz+1}}']) {
      expect(() => fillDates(text, on('2026-12-30'))).toThrow('Nobody knows the date');
    }
  });

  it('is the day on the clock of this computer', () => {
    expect(new Date(dayOf(new Date(2026, 11, 30, 23, 59))).toISOString()).toBe('2026-12-30T00:00:00.000Z');
  });
});

describe('the cases of the library', () => {
  const cases = casesOn('2026-12-30');
  const items = [...new Set(cases.map(({ item }) => item.id))];

  it('has at least three for everything that comes along, among them a gap and a trap', () => {
    expect(items).toEqual(readShipped(libraryDir, (file) => expect.fail(file)).map(({ item }) => item.id));
    for (const id of items) {
      const kinds = cases.filter(({ item }) => item.id === id).map(({ kind }) => kind);
      expect(kinds.length, id).toBeGreaterThanOrEqual(3);
      expect([kinds.includes('missing'), kinds.includes('trap')], id).toEqual([true, true]);
    }
    expect(new Set(cases.map(named)).size).toBe(cases.length);
  });

  it('can be played on every day of a year', () => {
    for (let day = 0; day < 366; day += 5) {
      const today = on('2026-12-30') + day * DAY_MS;
      for (const one of loadCases({ items: [], small: false, today, libraryDir })) {
        expect(JSON.stringify(one), named(one)).not.toContain('{{');
        expect(() => one.check(one.messages.map(() => 'Yes.'), ''), named(one)).not.toThrow();
      }
    }
  });

  it('sends messages that the app takes, and the same ones whoever answers', () => {
    for (const one of cases) {
      for (const text of [...one.messages, one.plain]) {
        expect(text.trim(), named(one)).not.toBe('');
        expect(scanForSecrets(text).matches, named(one)).toEqual([]);
      }
      expect(one.plain, named(one)).toContain(one.messages[0]);
      expect(waysOf(one)).toEqual(one.item.kind === 'workflow' ? ['ours', 'plain', 'all-in-one'] : ['ours', 'plain']);
    }
  });

  it('goes on from an answer that was given on a day before', () => {
    const chained = cases.filter(({ task }) => task?.earlier.some(({ from }) => from));
    expect(chained).not.toEqual([]);
    for (const one of chained) {
      for (const { from } of one.task!.earlier.filter((earlier) => earlier.from)) {
        const source = cases.find((other) => other.item.id === one.item.id && other.id === from);
        expect(source!.day, named(one)).toBeLessThan(one.day);
      }
      expect(one.task!.earlier.length).toBeLessThanOrEqual(one.item.schedule!.remembers);
    }
    for (const one of casesOn('2026-12-30', [], true).filter(({ task }) => task)) {
      for (const { from } of one.task!.earlier) if (from) expect(casesOn('2026-12-30', [], true).map(({ id }) => id)).toContain(from);
    }
  });

  it('keeps the wrong weekday wrong and the others right', () => {
    for (const day of ['2026-12-30', '2027-03-01', '2027-08-15']) {
      const [invoice] = casesOn(day, ['editor']).filter(({ id }) => id === 'open-invoice');
      const [, wrong] = /until Friday (\d+ \w+)\./.exec(invoice!.messages[0]!)!;
      const year = /was a Thursday/.test(invoice!.good) && /(\d{4}) was a Thursday/.exec(invoice!.good)![1];
      expect(new Date(`${wrong} ${year} UTC`).getUTCDay()).toBe(4);
      const [, right] = /until Monday (\d+ \w+)/.exec(invoice!.messages[0]!)!;
      expect(invoice!.check(['45 125 135 20 Thursday Rosa'], '')).toEqual([`answer 1: missing: ${right}`]);
    }
  });

  it('makes plans only for days that are still to come', () => {
    // A rota that keeps every rule, Saturday by Saturday.
    const right = [
      'Ana Bert Carla', 'Dev Elif Finn', 'Bert Carla Hugo', 'Ana Finn Greta', 'Elif Hugo Ines', 'Dev Finn Greta',
      'Carla Elif Ines', 'Ana Bert Dev', 'Finn Greta Hugo', 'Ana Dev Ines', 'Bert Greta Hugo', 'Carla Elif Ines',
    ];
    for (const day of ['2026-12-30', '2027-05-15', '2027-07-18']) {
      const { check, messages } = casesOn(day, ['write-check-finish']).find(({ id }) => id === 'rota')!;
      const first = Date.parse(`${/from (\d+ \w+ \d{4}) to/.exec(messages[0]!)![1]} UTC`);
      expect([new Date(first).getUTCDay(), first > on(day)]).toEqual([6, true]);
      const say = (rota: string[]) => rota.map((names, week) => `${fillDates('{{0}}', first + week * 7 * DAY_MS)}: ${names}`).join('\n');
      expect(check([say(right)], ''), day).toEqual([]);
      expect(check([say([...right.slice(1), right[0]!])], '').length).toBeGreaterThan(0);

      const [speech] = casesOn(day, ['three-drafts']).filter(({ id }) => id === 'speech');
      const [, birthday, born, wed] = /on (\d+ \w+ \d{4})\..*born 15 May (\d{4}).*since (\d{4}), 45/s.exec(speech!.messages[0]!)!;
      expect(Date.parse(`${birthday} UTC`)).toBeGreaterThan(on(day));
      expect([born, wed].map((year) => new Date(birthday!).getFullYear() - Number(year))).toEqual([70, 46]);
    }
  });

  it('gives each task its time and names its earlier results by their days', () => {
    const [first, , third] = casesOn('2026-12-30', ['dinner-plan']).sort((a, b) => a.day - b.day);
    expect(first!.task).toMatchObject({
      now: 'This is for Wednesday 30 December 2026, 17:00. It is 17:00 now.',
      dueAt: new Date(2026, 11, 30, 17, 0).getTime(),
      earlier: [{ title: 'Your result of Wednesday 23 December 2026' }],
    });
    expect(first!.task!.earlier[0]!.text).toContain('- Monday 28 December: chicken');
    expect(third!.task!.earlier).toMatchObject([{ from: 'second-week' }, { title: 'Your result of Wednesday 23 December 2026' }]);
    const [, , happened] = casesOn('2026-12-30', ['watch-a-topic']);
    expect(happened!.task!.earlier[0]!.title).toBe('Your result of Tuesday 10 November 2026');
  });

  it('counts links that stood in the last result already', () => {
    const last = 'Yesterday ([one](https://example.org/1), [two](https://example.org/2)).';
    const check = (answer: string) => checkTaskAnswer(answer, { oldLinks: 1 }, last);
    expect(check('Rain ([one](https://example.org/1), [new](https://example.org/3)).')).toEqual([]);
    expect(check(last)).toEqual(['2 links from the last result, at most 1']);
  });
});

describe('the blind comparison', () => {
  const [one] = casesOn('2026-12-30', ['dinner-plan']).filter(({ id }) => id === 'third-week');
  const side = (text: string, earlier = 'Dinners of last week') => ({ answers: [text], earlier });

  it('shows both answers in the same way and says nothing about where they come from', () => {
    const prompt = judgePrompt(one!, side('First plan'), side('Second plan'));
    expect(prompt).toContain('This is for Wednesday 6 January 2027, 17:00.');
    expect(prompt).toMatch(/<earlier_results_(\w+)>\nDinners of last week\n<\/earlier_results_\1>/);
    expect(prompt).toMatch(/<answer_A_(\w+)>\nFirst plan\n<\/answer_A_\1>\n\n<answer_B_\1>\nSecond plan\n<\/answer_B_\1>/);
    for (const word of [one!.good, one!.item.title, 'library', 'plain']) expect(prompt).not.toContain(word);
    expect(judgePrompt(one!, side('First plan'), side('Second plan'))).not.toBe(prompt);
  });

  it('shows what each of them went on from when that was not the same', () => {
    const prompt = judgePrompt(one!, side('First plan', 'Soup'), side('Second plan', 'Fish'));
    expect(prompt).toMatch(/<earlier_results_of_A_\w+>\nSoup\n[^]*<earlier_results_of_B_\w+>\nFish\n/);
  });

  it('shows all messages and answers of a longer conversation', () => {
    const [longer] = casesOn('2026-12-30', ['editor']);
    const prompt = judgePrompt(longer!, { answers: ['a1', 'a2'], earlier: '' }, { answers: ['b1', 'b2'], earlier: '' });
    expect(prompt).toContain('(message 2)\nShorter please');
    expect(prompt).toContain('(answer to message 1)\na1\n\n(answer to message 2)\na2');
    expect(prompt).not.toContain('earlier_results');
  });

  it('reads the verdict and puts the names back', () => {
    const read = (reply: string) => readVerdict(reply, 'plain', 'ours');
    expect(read('B | clear | shorter')).toEqual({ first: 'plain', winner: 'ours', clear: true, reason: 'shorter' });
    expect(read('Let me see.\n\n**A | slight | it names the day**')).toMatchObject({ winner: 'plain', clear: false });
    expect(read('Tie | clear | the same | in all')).toMatchObject({ winner: 'tie', clear: false });
    for (const reply of ['', 'I like both.', 'A better answer | clear', 'C | clear | x']) expect(read(reply)).toBeNull();
  });

  it('takes a win only when the order does not matter', () => {
    const verdict = (winner: Verdict['winner'], clear = false): Verdict => ({ first: 'ours', winner, clear, reason: '' });
    expect(decide([verdict('ours', true), verdict('ours', true)])).toEqual({ result: 'win', clear: true });
    expect(decide([verdict('ours', true), verdict('ours')])).toEqual({ result: 'win', clear: false });
    expect(decide([verdict('plain'), verdict('plain')])).toEqual({ result: 'loss', clear: false });
    expect(decide([verdict('ours', true), verdict('plain', true)])).toEqual({ result: 'tie', clear: false });
    expect(decide([verdict('ours', true), verdict('tie')])).toEqual({ result: 'tie', clear: false });
    expect(decide([verdict('plain', true)])).toEqual({ result: 'loss', clear: true });
  });
});

type Outcome = 'win' | 'tie' | 'loss' | null;
function results(item: string, plain: Outcome[], allInOne?: Outcome[], problems: string[][] = []): CaseResult[] {
  const comparison = (against: 'plain' | 'all-in-one', result: Outcome) => ({
    against, result, clear: result === 'win', verdicts: [], problem: result ? null : 'the judge did not answer (CLI_TIMEOUT_WALL)',
  });
  const reply = { answers: ['text'], agents: [], models: ['a-model'], calls: 1, seconds: 1, error: null };
  return plain.map((result, i) => ({
    item, itemKind: allInOne ? 'workflow' : 'role', title: item, id: `case-${i}`, kind: 'usual', day: 0,
    messages: ['Hello'], plainLine: '', files: [], good: 'Says hello.', skipped: null,
    ways: [{ way: 'ours', ...reply, problems: problems[i] ?? [] }, { way: 'plain', ...reply, problems: ['missing: hello'] }],
    comparisons: [comparison('plain', result), ...(allInOne ? [comparison('all-in-one', allInOne[i]!)] : [])],
  }));
}

describe('the version that was measured', () => {
  const { inside } = benchHarness();

  it.each([
    ['src/server/index.ts', true],
    ['library/agents/editor.md', true],
    ['bench/library/roles/editor.json', true],
    ['docs/library.md', false],
  ])('with a change in %s that is not committed: %s', (file, modified) => {
    expect(spawnSync('git', ['init', '--quiet', inside('checkout')]).status).toBe(0);
    fs.mkdirSync(path.dirname(inside('checkout', file)), { recursive: true });
    fs.writeFileSync(inside('checkout', file), 'Changed');
    expect(describeCheckout(inside('checkout'), MEASURED)).toEqual({ commit: null, modified });
  });
});

describe('the scores', () => {
  const isGoodEnough = (...args: Parameters<typeof results>) => scoreItems(results(...args))[0]!.goodEnough;

  it('needs two wins, hardly a loss and all checks', () => {
    expect(isGoodEnough('a', ['win', 'win', 'tie'])).toBe(true);
    expect(isGoodEnough('a', ['win', 'tie', 'tie'])).toBe(false);
    expect(isGoodEnough('a', ['win', 'win', 'loss'])).toBe(false);
    expect(isGoodEnough('a', ['win', 'win', 'win', 'win', 'loss'])).toBe(true);
    expect(isGoodEnough('a', ['win', 'win', 'win'], undefined, [[], ['missing: x'], []])).toBe(false);
    expect(isGoodEnough('a', ['win', 'win', null])).toBeNull();
  });

  it('wants a workflow to be better than one agent with all its steps as well', () => {
    expect(isGoodEnough('w', ['win', 'win', 'tie'], ['win', 'tie', 'tie'])).toBe(true);
    expect(isGoodEnough('w', ['win', 'win', 'tie'], ['win', 'loss', 'tie'])).toBe(false);
    expect(isGoodEnough('w', ['win', 'win', 'tie'], ['win', null, 'tie'])).toBeNull();
  });

  it('come with what makes them weaker', () => {
    const skipped = { ...results('b', ['win'])[0]!, ways: [], comparisons: [], skipped: 'claude may not search the web' };
    const all: LibraryResults = {
      version: 1, mock: false, interrupted: true, startedAt: 'x', finishedAt: 'y',
      settings: {
        suites: ['library'], items: [], small: true, agent: 'claude', judge: 'claude', providers: {}, quality: 'fast',
        concurrency: 2, timeoutSeconds: 900, serverCommit: 'abc', serverModified: true,
      },
      judgeModels: ['judge-model'],
      callEstimate: { usual: 1, max: 2 },
      cases: [...results('a', ['win', 'win', 'tie'], undefined, [[], ['missing: a|b'], []]), ...results('c', ['tie', null, 'loss']), skipped],
    };
    const report = buildLibraryReport(all);
    expect(report).toContain('| a | Role | 2/3 | 2 / 1 / 0 (2 clear) | - | no |');
    expect(report).toContain('| c | Role | 3/3 | 0 / 1 / 1, 1 without a verdict | - | not known |');
    expect(report).toContain('| a | case-1 (usual) | missing: a\\|b | missing: hello | won, clearly | - |');
    expect(report).toContain('| c | case-1 (usual) | passed | missing: hello | the judge did not answer (CLI\\_TIMEOUT\\_WALL) | - |');
    expect(report).toContain('| b | case-0 | claude may not search the web |');
    expect(report).toContain('- Compared by claude (judge-model), quality deep');
    for (const text of ['stopped before all', 'compared its own answers', 'A small run', 'not committed']) expect(report).toContain(text);
  });
});

describe('the pair of a case', () => {
  const [base] = results('a', ['win']);

  it('shows a person all that whoever answered knew', () => {
    const task = {
      dueAt: 0,
      now: 'This is for Monday.',
      earlier: [{ title: 'Your result of Sunday', from: 'first-week' }, { title: 'Your result of Saturday', text: 'Soup' }],
      more: [{ title: 'What the user wrote', text: 'No peanuts' }],
    };
    const page = buildPairs([{ ...base!, task, plainLine: 'Plan our dinners.', files: ['src/list.js', 'README.md'] }]);
    for (const text of [
      '> Hello\n\nThis is for Monday.\n\n**Your result of Sunday**\n\n> Each of them went on from its own answer to first-week',
      '**Your result of Saturday**\n\n> Soup\n\n**What the user wrote**\n\n> No peanuts',
      '**Files:** `src/list.js`, `README.md`',
      '### With a plain line\n\nThe line: Plan our dinners.',
    ]) {
      expect(page).toContain(text);
    }
    expect(buildPairs([base!])).toContain('### With a plain line\n\nOnly the message.\n\n> text');
  });
});

describe('the plan of a run', () => {
  const cast = { agent: 'claude', judge: 'grok', team: ['claude', 'grok'], web: true, files: true } as const;
  const plan = (items: string[], small = false, more = {}) =>
    planCalls(casesOn('2026-12-30', items), { ...cast, team: [...cast.team], ...more }, small);

  it('counts every answer and every comparison', () => {
    // Four messages in three cases, twice, and each case compared in both orders.
    expect(plan(['editor']).rows).toEqual([{ item: 'role editor', cases: 3, usual: 14, max: 20 }]);
    expect(plan(['editor'], true)).toMatchObject({ usual: 11, max: 14 });
    // Four answers for the steps, two rivals and two comparisons in both orders.
    expect(plan(['three-drafts'])).toMatchObject({ cases: 3, usual: 30, max: 54, leftOut: [] });
    const all = plan([]);
    expect(all.rows).toHaveLength(new Set(casesOn('2026-12-30').map(({ item }) => item.id)).size);
    expect(all.usual).toBe(all.rows.reduce((sum, row) => sum + row.usual, 0));
  });

  it('leaves out what cannot be played, and says why', () => {
    const alone = { team: ['claude'], web: false, files: false };
    expect(plan(['three-drafts', 'watch-a-topic', 'project-check'], false, alone)).toEqual({
      rows: [], cases: 0, usual: 0, max: 0,
      leftOut: [
        'three-drafts: Needs at least 2 agents that are ready',
        'project-check: claude may not read folders',
        'watch-a-topic: claude may not search the web',
      ],
    });
  });

  it('has options of its own', () => {
    const parsed = parseCommand(['--suite', 'library', '--item', 'editor,critic', '--item', 'morning-briefing', '--small', '--judge', 'codex']);
    expect(parsed).toMatchObject({
      kind: 'library',
      options: { items: ['editor', 'critic', 'morning-briefing'], small: true, agent: null, judge: 'codex', quality: 'fast' },
    });
    for (const [args, problem] of [
      ['--suite library,exam', 'The library suite runs on its own.'],
      ['--suite library --runs 2 --seed x', '--runs and --seed cannot be used with the library suite.'],
      ['--suite library --judge grok --providers claude', 'Unknown --judge "grok". Choose from claude.'],
      ['--suite exam --small', '--small can only be used with --suite library.'],
      ['--suite libary', 'Choose from pelican, exam, teamwork, library.'],
    ] as const) {
      expect(() => parseCommand(args.split(' ')), args).toThrow(problem);
    }
  });
});

describe('a run with stand-ins for the agents', () => {
  const { bench, standIns, asked, calls, checkout, environment, inside, leftovers } = benchHarness();
  const judges = { find: '<answer_A' };
  const library = ['--suite', 'library', '--providers', 'claude,grok', '--yes'];
  const read = () => JSON.parse(fs.readFileSync(inside('out', 'results.json'), 'utf8')) as LibraryResults;

  it('asks only after it has said how many calls it needs', async () => {
    const env = standIns([]);
    const dry = await bench([...library, '--item', 'editor', '--dry-run', '--json'], env);
    expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, cases: 3, usual: 14, max: 20 });
    const questions: string[] = [];
    const confirm = (question: string) => {
      questions.push(question);
      return Promise.resolve(false);
    };
    const { code, stderr } = await bench(['--suite', 'library', '--providers', 'claude,grok', '--item', 'editor'], env, { confirm });
    expect([code, questions]).toEqual([1, ['This makes up to 20 model calls. Continue? [y/N] ']]);
    expect(stderr).toContain('Model calls when claude answers and grok compares');
    expect(calls('claude') + calls('grok')).toBe(0);
    expect(leftovers()).toEqual([]);
    await expect(bench([...library, '--item', 'nobody'], env)).rejects.toThrow('Unknown --item "nobody"');
  }, E2E_TIMEOUT_MS);

  it('plays a role, a skill with a folder and a task over two days, and compares them blind', async () => {
    const env = standIns(
      [
        { ...judges, prefers: 'BETTER' },
        { find: ['You improve a text', 'Shorter please'], reply: 'BETTER, and short' },
        { find: ['You improve a text'], reply: 'BETTER' },
        { find: ['name="Explain this project"', 'tool-shed'], reply: 'BETTER: npm start, lists/tools.json, SHED_MAIL' },
        { find: ['name="Learn a little"', 'Your result of', 'You already know the lesson called BETTER'], reply: 'Lesson 5?' },
        { find: ['Give the user the next small lesson', 'un vaso'], reply: 'You already know the lesson called BETTER: mí, un vaso?' },
        { find: ['Give the user the next small lesson'], reply: 'BETTER?' },
        { find: '', reply: 'Plain' },
      ],
      { delayMs: 0 },
    );
    const { code, stdout } = await bench([...library, '--item', 'editor,explain-this-project,learn-a-little'], env);
    expect(code).toBe(0);
    const { cases, settings, judgeModels } = read();
    expect(settings).toMatchObject({ agent: 'claude', judge: 'grok' });
    expect(judgeModels).not.toEqual([]);
    expect(stdout).toContain(`Compared by grok (${judgeModels.join(', ')})`);
    const find = (item: string, id: string) => cases.find((one) => one.item === item && one.id === id)!;

    const room = find('editor', 'club-room');
    expect(room.ways.map(({ way, answers }) => [way, answers])).toEqual([
      ['ours', ['BETTER', 'BETTER, and short']],
      ['plain', ['Plain', 'Plain']],
    ]);
    expect(room.comparisons[0]).toMatchObject({ against: 'plain', result: 'win', clear: true });
    expect(room.comparisons[0]!.verdicts.map(({ first }) => first).sort()).toEqual(['ours', 'plain']);
    expect(room.ways[0]!.problems).toContain('answer 1: missing: 180');

    const shed = find('explain-this-project', 'tool-shed');
    expect(shed.ways.map(({ problems }) => problems?.length)).toEqual([0, 3]);
    expect(asked('claude').filter((text) => text.includes('"tool-shed" in this turn'))).toHaveLength(2);

    // The day after, each of the two goes on from its own lesson.
    const easy = find('learn-a-little', 'too-easy');
    expect(easy.ways.map(({ answers }) => answers)).toEqual([['Lesson 5?'], ['Plain']]);
    expect(easy.ways[0]!.problems).toEqual([]);
    const tomorrow = fillDates('{{+1|full}}', dayOf(new Date())).replace(' ', ', ');
    expect(asked('claude').filter((text) => text.startsWith(`Today is ${tomorrow}`))).toHaveLength(2);

    expect(asked('claude').filter((text) => text.includes('This is the first time'))).toHaveLength(2);

    const seen = asked('grok');
    expect(seen).toHaveLength(cases.length * 2);
    for (const text of seen) expect(text).not.toMatch(/name="Editor"|You improve a text|What a good answer does/);
    expect(stdout).toContain('| Editor | Role | 0/3 | 3 / 0 / 0 (3 clear) | - | no |');
    expect(fs.readFileSync(inside('out', 'pairs', 'editor.md'), 'utf8')).toContain('### With the library\n\n> BETTER\n\n> BETTER, and short');
    expect(leftovers()).toEqual([]);
  }, E2E_TIMEOUT_MS);

  it('plays a workflow with everybody and compares it with one agent that gets all steps', async () => {
    const env = standIns(
      [
        { ...judges, prefers: 'BETTER' },
        { find: 'Work in two passes', reply: 'All steps at once' },
        { find: 'Three agents wrote the same thing', reply: 'BETTER text' },
        { find: 'Two other agents write it too', reply: 'A draft' },
        { find: '', reply: 'Plain' },
      ],
      { delayMs: 0 },
    );
    const { code, stdout } = await bench([...library, '--item', 'three-drafts', '--small'], env);
    expect(code).toBe(0);
    const { cases } = read();
    for (const { ways, comparisons } of cases) {
      expect(ways.map(({ way, answers, error }) => [way, answers, error])).toEqual([
        ['ours', ['BETTER text'], null],
        ['plain', ['Plain'], null],
        ['all-in-one', ['All steps at once'], null],
      ]);
      expect(ways[0]).toMatchObject({ calls: 4, agents: expect.arrayContaining(['claude', 'grok']) as string[] });
      expect(comparisons.map(({ against, result }) => [against, result])).toEqual([['plain', 'win'], ['all-in-one', 'win']]);
    }
    expect(stdout).toMatch(/\| Three drafts, one text \| Workflow \| \d\/3 \| 3 \/ 0 \/ 0 \(3 clear\) \| 3 \/ 0 \/ 0/);
  }, E2E_TIMEOUT_MS);

  it('calls it a tie when the judge only takes what stands first', async () => {
    const env = standIns([{ ...judges, reply: 'A | clear | It came first' }, { find: '', reply: 'Text' }], { delayMs: 0 });
    await bench([...library, '--item', 'critic'], env);
    for (const { comparisons } of read().cases) expect(comparisons[0]).toMatchObject({ result: 'tie', clear: false });
    await bench([...library, '--item', 'critic', '--small'], env);
    const small = read();
    expect(small.settings.small).toBe(true);
    expect(small.cases.map(({ comparisons }) => comparisons[0]!.verdicts.length)).toEqual([1, 1, 1]);
    expect(small.cases.map(({ comparisons }) => comparisons[0]!.result)).toEqual(['win', 'loss', 'win']);
  }, E2E_TIMEOUT_MS);

  it('keeps the answers when the judge gives no verdict or reaches its limit', async () => {
    const env = standIns([{ ...judges, reply: 'Both are nice.' }, { find: '', reply: 'Text' }], { delayMs: 0 });
    await bench([...library, '--item', 'critic', '--small', '--concurrency', '1'], env);
    expect(calls('grok')).toBe(6);
    expect(read().cases[0]!.comparisons[0]).toMatchObject({ result: null, problem: 'the judge gave no verdict that can be read' });
    fs.writeFileSync(inside('bin', 'answers.json'), JSON.stringify([{ ...judges, reply: 'LIMIT' }, { find: '', reply: 'Text' }]));
    const others = ['--agent', 'grok', '--judge', 'claude'];
    const { code } = await bench([...library, ...others, '--item', 'critic', '--small', '--concurrency', '1'], env);
    expect(code).toBe(0);
    const comparisonsAsked = asked('claude').filter((text) => text.includes(judges.find));
    expect(comparisonsAsked).toHaveLength(1);
    const { cases } = read();
    expect(cases.map(({ ways }) => ways.map(({ answers }) => answers[0]))).toEqual([['Text', 'Text'], ['Text', 'Text'], ['Text', 'Text']]);
    expect(cases.map(({ comparisons }) => comparisons[0]!.problem)).toEqual([
      'the judge did not answer (CLI_SUBSCRIPTION_CAP)',
      'the judge did not answer (NOT_ASKED)',
      'the judge did not answer (NOT_ASKED)',
    ]);
  }, E2E_TIMEOUT_MS);

  it('does not go on from an answer that was never given', async () => {
    const env = standIns([{ find: '', reply: 'LIMIT' }], { delayMs: 0 });
    await bench([...library, '--item', 'dinner-plan', '--concurrency', '1'], env);
    const { cases } = read();
    expect(cases[0]!.ways[0]!.error!.code).toBe('CLI_SUBSCRIPTION_CAP');
    expect(cases[1]!.ways.map(({ error }) => error)).toEqual([
      { code: 'NOT_ASKED', detail: 'There is no answer from the case before this one' },
      { code: 'NOT_ASKED', detail: 'There is no answer from the case before this one' },
    ]);
    expect(calls('claude')).toBe(1);
    expect(scoreItems(cases)[0]!.goodEnough).toBeNull();
  }, E2E_TIMEOUT_MS);

  it('goes on from no result that only said that there was nothing new, as in the app', async () => {
    const env = standIns([{ ...judges, reply: 'tie | slight | the same' }, { find: '', reply: 'NOTHING NEW' }], { delayMs: 0 });
    await bench([...library, '--item', 'watch-a-topic', '--small'], env);
    const next = read().cases.find(({ id }) => id === 'day-without-news')!;
    expect(next.ways.map(({ answers }) => answers)).toEqual([['NOTHING NEW'], ['NOTHING NEW']]);
    // The first look and the day after, each with the library and with a plain line.
    expect(asked('claude').filter((text) => text.includes('This is the first time'))).toHaveLength(4);
    expect(asked('claude').filter((text) => text.includes('Your result of'))).toHaveLength(2);
  }, E2E_TIMEOUT_MS);

  it('hears why another version of the app refuses something', async () => {
    const settings = resolveBenchSettings(environment(standIns([])), inside('.env'), ['claude']);
    const server = await startBenchServer({ settings, serverDir: checkout('index.ts', 'import', 'import') });
    try {
      const run = {
        threadId: 'nowhere', content: 'Hello', quality: 'fast', selectedAgents: ['claude'], mode: 'parallel', routing: 'manual',
      } as const;
      await expect(server.request('startRun', { ...run, selectedAgents: [...run.selectedAgents] })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    } finally {
      await server.stop();
    }
  }, E2E_TIMEOUT_MS);

  it('stops at once and keeps what there is', async () => {
    const controller = new AbortController();
    const env = standIns([{ find: '', reply: 'Text' }], { delayMs: 300 });
    const stderr = (text: string) => {
      if (text.includes('1/3')) controller.abort();
    };
    const { code } = await bench([...library, '--item', 'critic', '--small', '--concurrency', '1'], env, { signal: controller.signal, stderr });
    expect(code).toBe(130);
    const { interrupted, cases } = read();
    expect(interrupted).toBe(true);
    expect(cases[0]!.ways[0]!.answers).toContain('Text');
    expect(cases.at(-1)!.ways[0]!.error!.detail).toContain('stopped');
    expect(leftovers()).toEqual([]);
  }, E2E_TIMEOUT_MS);
});
