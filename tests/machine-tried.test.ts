import { beforeEach, describe, expect, it } from 'vitest';
import { readCommandLine } from '../src/server/machines/command-line.js';
import { attemptIn, mayDeleteFiles, triedOf } from '../src/server/machines/tried.js';
import { MACHINE_LIMITS, REFUSAL_WORDS, type MachineTool, type StepState } from '../src/shared/machines.js';
import { ground, type Ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';

/** What the app says about whether somebody tried the changes: only out of its own steps, and rather too little than too much. */

/** `known`: how it ends says how the test ended. `well`: only when it ends well. `unknown`: it never does. */
const says = (command: string): 'known' | 'well' | 'unknown' | 'nothing' => {
  const attempt = attemptIn(command);
  if (!attempt) return 'nothing';
  return attempt.tellsError ? 'known' : attempt.tellsWell ? 'well' : 'unknown';
};

describe('a line for bash', () => {
  const words = (line: string) => readCommandLine(line).commands.map((one) => one.words);

  it('comes apart into its commands, without quotes and without where the output goes', () => {
    expect(readCommandLine('cd shop && npm test -- "one \\"thing\\"" \'a b\' 2>&1 > out.txt')).toEqual({
      commands: [{ words: ['cd', 'shop'], at: 0 }, { words: ['npm', 'test', '--', 'one "thing"', 'a b'], at: 11 }], isChain: true, isWhole: true,
    });
    expect(words('a "b c"d \'\' &>> all.log && e <in >>out')).toEqual([['a', 'b cd', ''], ['e']]);
    expect(words('one \\\n two # three | four\n')).toEqual([['one', 'two']]);
    expect(words('one | two |& three || four & five; six\nseven')).toEqual([['one'], ['two'], ['three'], ['four'], ['five'], ['six'], ['seven']]);
    expect(words('A=$(one "$(two x)") three')).toEqual([['two', 'x'], ['one', ''], ['A=', 'three']]);
    expect(words('one `two` "`three`" four')).toEqual([['two'], ['three'], ['one', '', '', 'four']]);
    expect(words('diff <(one) <(two)')).toEqual([['one'], ['two'], ['diff']]);
    expect(words('one && > a; (two) > b; 2>c three')).toEqual([['one'], [], ['two'], ['three']]);
  });

  it('is a chain only when nothing but && holds it together', () => {
    const isChain = (line: string) => readCommandLine(line).isChain;
    for (const line of ['a', 'a;', '\n\na\n', 'a &&\n\n b', '(cd x && a) && b', 'a 2>&1 &>x', 'a "b; c | d"', "a '&' \\;", 'a # b; c', 'cat <<X && a\nb; c\nX\n']) {
      expect(isChain(line), line).toBe(true);
    }
    for (const line of [
      'a; b', 'a\nb', 'a | b', 'a || b', 'a & b', 'a &', 'a |& b', '(a; b)', 'a $(b)', 'a "$(b)"', '`a`', 'a <(b)', 'a() { b; }', "a $'b'", 'cat <<X\nb\nX\na',
    ]) expect(isChain(line), line).toBe(false);
  });

  it('that is open at its end is not read as if it were whole', () => {
    for (const line of ['a "b', "a 'b", '(a', 'a $(b', '`a', 'cat <<X\nb', 'cat <<X']) {
      expect(readCommandLine(line), line).toMatchObject({ isChain: false, isWhole: false });
    }
    expect(words("cat > a.sh <<'X Y'\nnpm test\n  X Y\nX Y\nls")).toEqual([['cat'], ['ls']]);
    expect(words('cat <<-X\n\tnpm test\n\tX\nls')).toEqual([['cat'], ['ls']]);
  });
});

describe('a command that tests, checks or builds', () => {
  it.each([
    'npm test', 'npm t', 'npm run test', 'npm run build', 'npm run lint:css', 'npm run -s typecheck', 'npm --prefix shop test', 'npm -w shop run test:unit', 'npm test -- --run src/a.test.ts',
    'pnpm test', 'pnpm --filter shop lint', 'yarn build', 'yarn workspace shop test', 'bun test', 'bun run check',
    'npx vitest run', 'npx --yes tsc --noEmit', './node_modules/.bin/jest', 'node_modules/.bin/eslint .', 'npx playwright test', 'npm exec vitest run',
    'node --test', 'node --test tests/', 'node --check server.js', 'node scripts/run-tests.mjs', 'npx tsx scripts/check.ts', 'node node_modules/vitest/vitest.mjs run',
    'pytest -q', 'pytest -v', 'python -m pytest tests', 'python3 -m unittest', 'python manage.py test', 'python3 test_prices.py', '.venv/bin/pytest', 'poetry run pytest', 'uv run mypy .',
    'cargo test', 'cargo +nightly clippy', 'go test ./...', 'go vet ./...', 'dotnet build', 'swift test', 'mvn -q clean package', './gradlew :app:testDebugUnitTest', 'make', 'make -j4 test',
    'cmake --build out', 'ruff check .', 'prettier --check .', 'bundle exec rspec', './test.sh', 'bash scripts/build.sh', 'bash build.sh -c Release', 'sh -c "npm test"', 'bash -euo pipefail -c "npm test"',
    'cd shop && npm test', '(cd shop && npm ci && npm test)', 'CI=1 NO_COLOR=1 npm test', 'timeout 120 npm test', 'timeout -k 5 2m npm test', 'time npm test', 'env CI=1 npm test',
    'npm test > out.txt 2>&1', '(npm test) > out.txt', 'npm test 2>/dev/null;', '# all of them\nnpm test\n', 'cd shop &&\n  npm test', 'bash -lc "cd shop && npm test"', '. .venv/bin/activate && pytest', 'exec npm test',
    'npm run lint && npm test', 'echo "npm test | tail" && npm test',
  ])('tells how that ended: %s', (command) => {
    expect(says(command)).toBe('known');
  });

  it.each([
    'npm test && echo done', 'npm test && git add . && git commit -m "One"', 'npm run build && node dist/server.js --once', 'npm test && true', 'npm test && > log',
  ])('may have ended with an error of something else: %s', (command) => {
    expect(says(command)).toBe('well');
  });

  it.each([
    'npm test | tail', 'npm test 2>&1 | tail -20', 'npm test |& tee log', 'npm test || true', 'npm test || echo failed', 'npm test; true', 'npm test; echo $?', 'npm test\n> log', 'npm test &', 'npm test & wait',
    'npm test\necho done', 'true; npm test', 'set -o pipefail; npm test | tail', '! npm test', '! (npm test)', 'if npm test; then echo ok; fi', 'for a in 1 2; do npm test; done', 'while ! npm test; do sleep 1; done',
    'out=$(npm test 2>&1); echo "$out"', 'echo "$(npm test)"', 'echo `npm test`', 'cat <(npm test)', '{ npm test; } > log', 'npm() { true; }; npm test', 'function npm { true\n} && npm test',
    'exit 0 && npm test', 'exec true && npm test', '(exit 0) && npm test', "trap 'exit 0' EXIT && npm test", 'bash -c "npm test | tail"', "sh -c 'npm test || true'", "bash -c 'npm test; exit 0'", '! bash -c "npm test"',
    'npm run test --if-present', 'npx vitest run --passWithNoTests', 'ruff check --exit-zero .', 'npm test "', "npm test $'\\'' || true #'",
  ])('does not tell how that ended: %s', (command) => {
    expect(says(command)).toBe('unknown');
  });

  it.each([
    '', 'ls', 'echo npm test', 'echo "npm test"', 'git commit -m "npm test"', 'grep -r "npm test" .', 'cat package.json # npm test', 'npm ci', 'npm install vitest', 'npm i -D eslint', 'yarn add jest', 'pnpm add -D vitest',
    'npm run', 'npm run dev', 'npm constructor', 'constructor build', '__proto__ test', 'toString --test', 'npm start', 'npm run deploy', 'pip install pytest', 'apt-get install -y shellcheck', 'which tsc', 'command -v pytest', 'npx tsc --version', 'npx tsc -v', 'npx jest --help', 'npx jest --listTests',
    'pytest --collect-only', 'make -n test --dry-run', 'make clean', 'make install', 'cargo run', 'cargo add test', 'go run ./cmd/build', 'node server.js', 'node -e "test()"', 'node --input-type=module -e "test"', 'python -c "import test"',
    'python -m http.server', 'python -m venv build', 'test -f package.json', '[ -f test.sh ]', 'cat test.sh', 'chmod +x test.sh', 'rm -rf dist build', 'mkdir tests', 'vite', 'prettier --write .', 'perl -pi -e s/a/b/ test.pl',
    "cat > test.sh <<'EOF'\nnpm test\nEOF", "cat > test.sh <<'EOF'\nnpm test\n",
  ])('is not: %s', (command) => {
    expect(says(command)).toBe('nothing');
  });
});

it('a command that can have taken a file away is known, and one that nobody can read counts as such', () => {
  for (const command of ['ls -la', 'git status && git diff --stat', 'cat a | head', 'cd shop; grep -rn "rm -rf" .', 'npm test', 'npm run build | tail', 'find . -name "*.ts"', 'cp a.pdf ../results/', 'git commit -am "One"']) {
    expect(mayDeleteFiles(command), command).toBe(false);
  }
  for (const command of [
    'rm a.ts', 'cd shop && rm a.ts', 'ls; rm a.ts', 'git rm a.ts', 'git checkout .', 'git clean -fd', 'find . -name "*.ts" -delete', 'find . -exec rm {} +', 'mv a.ts b.ts', 'node clean.js', 'python3 -c "import os"',
    'echo $(rm a.ts)', 'bash -c "rm a.ts"', 'ls "', 'npm install',
  ]) expect(mayDeleteFiles(command), command).toBe(true);
});

describe('what was tried last', () => {
  let g: Ground;
  let machineId: string;
  let threadId: string;
  beforeEach(() => {
    g = ground();
    threadId = g.thread('The shop');
    machineId = g.store.claim(threadId, 'tag', 1).id;
    g.store.made(machineId, 'vm-1', SIZE, 1_000);
  });

  /** One step from `at` to `end`. A command ends well unless something else is said. */
  function step(at: number, command: string, o: { tool?: MachineTool; end?: number | null; state?: StepState; code?: number | null; tail?: string; messageId?: string } = {}): void {
    const { tool = 'workspace_run', end = at + 10, state = 'done', messageId = 'a1' } = o;
    const { id } = g.store.startStep({ machineId, threadId, runId: 'r', messageId, agent: 'claude', tool, why: '', command }, at);
    if (end !== null && state !== 'running') g.store.endStep(id, { state, exitCode: o.code ?? (state === 'done' && tool === 'workspace_run' ? 0 : null), tail: o.tail }, end);
  }
  const tried = (o: { changedAt?: number | null; others?: number; hasDeleted?: boolean } = {}) =>
    triedOf(g.db, { machineId, changedAt: 2_000, others: 0, hasDeleted: false, ...o });

  it('is the newest test, with its end by the clock of the app', () => {
    expect(tried()).toBeNull();
    step(2_900, 'ls');
    expect(tried()).toBeNull();
    step(3_000, 'npm test', { state: 'failed', code: 1 });
    expect(tried()).toEqual({ command: 'npm test', end: 'error', code: 1, at: 3_010, isAfter: true, others: 0 });
    step(4_000, 'cd shop &&  npm test', { end: 9_000 });
    step(9_500, 'git status');
    expect(tried({ others: 2 })).toEqual({ command: 'cd shop && npm test', end: 'well', code: null, at: 9_000, isAfter: true, others: 2 });
  });

  it('says that nobody knows how the test ended when the command does not say it', () => {
    for (const [i, command] of ['npm test | tail', 'npm test || true', 'npm test; exit 0'].entries()) {
      step(3_000 + i * 100, command);
      expect(tried(), command).toMatchObject({ command, end: 'unknown', code: null, isAfter: true });
    }
    step(4_000, 'npm test | tail', { state: 'failed', code: 2 });
    expect(tried()).toMatchObject({ end: 'unknown', code: null });
    step(5_000, 'npm test && git commit -m One', { state: 'failed', code: 1 });
    expect(tried()).toMatchObject({ end: 'unknown', code: null });
  });

  it('says the same when nobody saw the end', () => {
    step(3_000, 'npm test', { state: 'stopped' });
    expect(tried()).toMatchObject({ end: 'unknown', at: 3_010 });
    step(4_000, 'npm test', { state: 'unknown' });
    expect(tried()).toMatchObject({ end: 'unknown', at: 4_010 });
    step(5_000, 'npm test', { state: 'failed', code: null, tail: 'Killed' });
    expect(tried()).toMatchObject({ end: 'unknown', at: 5_010 });
    step(6_000, 'npm test', { state: 'running' });
    expect(tried()).toMatchObject({ end: 'unknown', at: 6_000 });
  });

  it('is none that was refused before it began', () => {
    step(3_000, 'npm test');
    step(4_000, 'npm run build', { state: 'failed', tail: REFUSAL_WORDS.too_many_jobs });
    expect(tried()).toMatchObject({ command: 'npm test', end: 'well', isAfter: true });
    step(5_000, 'npm run build', { state: 'failed', tail: REFUSAL_WORDS.failed });
    expect(tried()).toMatchObject({ command: 'npm run build', end: 'unknown' });
  });

  it('is an older one when a file on the card is not older than its start', () => {
    step(3_000, 'npm test', { end: 5_000 });
    expect(tried({ changedAt: 2_999 })).toMatchObject({ isAfter: true });
    for (const changedAt of [3_000, 4_000, 6_000]) expect(tried({ changedAt }), String(changedAt)).toMatchObject({ isAfter: false });
  });

  it('is an older one after a tool has written something, also at the same time', () => {
    for (const tool of ['workspace_write', 'workspace_change'] as const) {
      step(3_000, 'npm test');
      expect(tried()).toMatchObject({ isAfter: true });
      step(3_500, 'shop/a.ts', { tool });
      expect(tried(), tool).toMatchObject({ isAfter: false });
      g.db.run('DELETE FROM machine_steps');
    }
    step(2_990, 'shop/a.ts', { tool: 'workspace_write', end: 3_005 });
    step(3_000, 'npm test');
    expect(tried()).toMatchObject({ isAfter: false });
    step(4_000, 'npm test');
    expect(tried()).toMatchObject({ isAfter: true });
  });

  it('is none the less the newest when only a finished file was written, or nothing', () => {
    step(3_000, 'npm test');
    step(3_100, 'results/what-i-did.md', { tool: 'workspace_write' });
    step(3_200, '/work/results/page.html', { tool: 'workspace_change' });
    step(3_300, 'shop/a.ts', { tool: 'workspace_change', state: 'failed', tail: REFUSAL_WORDS.old_missing });
    step(3_350, 'shop/a.ts', { tool: 'workspace_write', state: 'failed', tail: 'This is too much at once.' });
    step(3_400, 'shop/a.ts', { tool: 'workspace_read' });
    expect(tried()).toMatchObject({ isAfter: true });
    for (const place of ['results/../shop/a.ts', 'resultsx/a.ts', 'shop/results/a.ts', 'results']) {
      step(3_500, place, { tool: 'workspace_write' });
      expect(tried(), place).toMatchObject({ isAfter: false });
      g.db.run("DELETE FROM machine_steps WHERE started_at = 3500");
    }
  });

  it('is an older one when a file was deleted and a later command can have done it', () => {
    step(3_000, 'npm test');
    step(3_100, 'git diff --stat');
    expect(tried({ hasDeleted: true })).toMatchObject({ isAfter: true });
    expect(tried({ changedAt: null })).toMatchObject({ isAfter: true });
    step(3_200, 'rm shop/old.ts');
    expect(tried({ hasDeleted: true })).toMatchObject({ isAfter: false });
    // Whoever does not say whether one was deleted, or has nothing but deleted ones, hears the same.
    expect(triedOf(g.db, { machineId, changedAt: 2_000, others: 0 })).toMatchObject({ isAfter: false });
    expect(tried({ changedAt: null, hasDeleted: false })).toMatchObject({ isAfter: false });
    expect(tried()).toMatchObject({ isAfter: true });
    step(4_000, 'rm shop/older.ts && npm test');
    expect(tried({ hasDeleted: true })).toMatchObject({ isAfter: true });
    step(5_000, 'npm test && rm shop/oldest.ts');
    expect(tried({ hasDeleted: true })).toMatchObject({ isAfter: false });
  });

  it('is none of an answer that was taken back, and nothing written in one counts', () => {
    for (const [messageId, at] of [['a1', 1_500], ['a2', 3_500]] as const) g.store.answerBegins({ machineId, threadId, runId: messageId, messageId, agent: 'claude' }, at);
    step(3_000, 'npm test', { state: 'failed', code: 1 });
    step(4_000, 'npm run lint', { messageId: 'a2' });
    step(4_100, 'shop/a.ts', { tool: 'workspace_write', messageId: 'a2' });
    expect(tried()).toMatchObject({ command: 'npm run lint', isAfter: false });
    g.db.run("UPDATE machine_answers SET taken_back_at = 5000 WHERE message_id = 'a2'");
    expect(tried()).toMatchObject({ command: 'npm test', end: 'error', isAfter: true });
    // The same answer once more, after going back.
    step(6_000, 'npm run build', { messageId: 'a2' });
    expect(tried()).toMatchObject({ command: 'npm run build', end: 'well', isAfter: true });
    g.db.run('UPDATE machine_answers SET taken_back_at = 7000');
    expect(tried()).toBeNull();
    // Undone.
    g.db.run('UPDATE machine_answers SET taken_back_at = NULL');
    expect(tried()).toMatchObject({ command: 'npm run build' });
  });

  it('is none of the workspace that was there before, and none of another conversation', () => {
    step(3_000, 'npm test');
    g.store.made(machineId, 'vm-2', SIZE, 3_500);
    expect(tried()).toBeNull();
    const other = g.store.claim(g.thread('A trip'), 'tag', 1).id;
    g.store.made(other, 'vm-3', SIZE, 1);
    step(4_000, 'npm test');
    expect(triedOf(g.db, { machineId: other, changedAt: null, others: 0 })).toBeNull();
    expect(tried()).toMatchObject({ command: 'npm test' });
  });

  it('names a long command from the test on, without signs that nobody sees', () => {
    const long = `cat > shop/a.test.ts <<'EOF'\n${'const a = 1;\n'.repeat(20)}EOF\nnpm test -- a\u202e 2>&1 | tail -20`;
    step(3_000, long);
    expect(tried()).toMatchObject({ command: '…npm test -- a[U+202E] 2>&1 | tail -20', end: 'unknown' });
    step(4_000, `npm test ${'a'.repeat(300)}`);
    const { command, end } = tried()!;
    expect([[...command].length, command.startsWith('npm test aaa'), command.endsWith('a…'), end]).toEqual([120, true, true, 'well']);
  });

  it('does not tell how one ended of which only the beginning was kept', () => {
    step(3_000, `npm test ${'ä'.repeat(MACHINE_LIMITS.stepTailBytes)} || true`);
    expect(tried({ hasDeleted: true })).toMatchObject({ end: 'unknown', isAfter: false });
    expect(tried()).toMatchObject({ end: 'unknown', isAfter: true });
    step(4_000, 'npm test');
    step(5_000, `echo ${'ä'.repeat(MACHINE_LIMITS.stepTailBytes)}; rm shop/a.ts`);
    expect(tried({ hasDeleted: true })).toMatchObject({ end: 'well', isAfter: false });
  });
});
