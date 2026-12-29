import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAgyCliArgs,
  buildAgyPrintPrompt,
  parseAgyNdjsonLine,
} from '../src/server/adapters/antigravity.js';
import { parseClaudeNdjsonLine } from '../src/server/adapters/claude.js';
import { parseGrokNdjsonLine } from '../src/server/adapters/grok.js';
import {
  buildScrubbedEnv,
  runNdjsonProcess,
  type ProcessStreamEvent,
} from '../src/server/adapters/process-runner.js';
import {
  buildSeatbeltParams,
  canonicalizePath,
  ensureExternalSandboxDir,
  wrapWithSeatbelt,
} from '../src/server/sandbox/seatbelt.js';
import { AppError, ERROR_CODES } from '../src/shared/errors.js';
import type { AdapterEvent } from '../src/shared/types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(THIS_DIR, 'fixtures');

function readFixtureLines(provider: 'claude' | 'agy' | 'grok', filename: string): string[] {
  const fullPath = path.join(FIXTURES_DIR, provider, filename);
  return fs
    .readFileSync(fullPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  return !isPidAlive(pid);
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// =============================================================================
// 1. Golden Fixture Parser Tests (Claude, Antigravity, Grok)
// =============================================================================

describe('CLI NDJSON golden fixture parsers', () => {
  it('parses tests/fixtures/claude/basic.ndjson including allowed and limited rate_limit_event frames', () => {
    const lines = readFixtureLines('claude', 'basic.ndjson');
    const allEvents: AdapterEvent[] = [];
    let streamedText = '';
    let streamedThinking = '';

    for (const line of lines) {
      const parsed = parseClaudeNdjsonLine(line, {
        hasStreamedText: streamedText.length > 0,
        hasStreamedThinking: streamedThinking.length > 0,
      });
      for (const ev of parsed) {
        allEvents.push(ev);
        if (ev.type === 'text_delta') streamedText += ev.text;
        if (ev.type === 'thinking_delta') streamedThinking += ev.text;
      }
    }

    const initEv = allEvents.find((e) => e.type === 'init');
    expect(initEv).toEqual({
      type: 'init',
      provider: 'claude',
      transport: 'cli-oneshot',
      model: 'claude-sonnet-4-5',
    });

    // Verify both allowed and limited rate_limit_event frames parsed without throwing
    const rateEvents = allEvents.filter(
      (e): e is Extract<AdapterEvent, { type: 'rate_limit' }> => e.type === 'rate_limit',
    );
    expect(rateEvents).toHaveLength(2);
    expect(rateEvents[0]).toMatchObject({
      type: 'rate_limit',
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAtMs: 1770000000 * 1000,
    });
    expect(rateEvents[1]).toMatchObject({
      type: 'rate_limit',
      status: 'limited',
      rateLimitType: 'five_hour',
      resetsAtMs: 1770003600 * 1000,
    });

    // Verify no duplicate text/thinking from trailing assistant/result summary frames
    expect(streamedThinking).toBe('Evaluating SQLite WAL concurrency semantics...');
    expect(streamedText).toBe(
      'SQLite WAL mode allows concurrent readers alongside a single writer without blocking.',
    );

    const usageEvents = allEvents.filter(
      (e): e is Extract<AdapterEvent, { type: 'usage' }> => e.type === 'usage',
    );
    expect(usageEvents.some((u) => u.usage.inputTokens === 192 && u.usage.cachedTokens === 64)).toBe(
      true,
    );
    expect(usageEvents.some((u) => u.usage.outputTokens === 42 && u.usage.costUsd === 0.0021)).toBe(
      true,
    );

    // The figures of a real plan: the CLI puts nearly the whole prompt into its cache.
    const cached = '{"type":"result","usage":{"input_tokens":2,"cache_creation_input_tokens":1984,"cache_read_input_tokens":0,"output_tokens":3015}}';
    expect(parseClaudeNdjsonLine(cached)).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 1986, outputTokens: 3015, cachedTokens: 0 },
    });

    // Malformed / blank lines are ignored safely
    expect(parseClaudeNdjsonLine('')).toEqual([]);
    expect(parseClaudeNdjsonLine('{not-json')).toEqual([]);

    // Error result classification
    const authErr = parseClaudeNdjsonLine(
      JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in. Run claude login.' }),
    );
    expect(authErr).toEqual([
      expect.objectContaining({ type: 'error', code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false }),
    ]);
  });

  it('does not take an overloaded service for a used-up plan', () => {
    const errorFor = (result: string) =>
      parseClaudeNdjsonLine(JSON.stringify({ type: 'result', is_error: true, result }));
    for (const text of [
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      'API Error: Repeated 529 Overloaded errors',
    ]) {
      expect(errorFor(text)).toEqual([
        expect.objectContaining({
          code: ERROR_CODES.CLI_EXIT_NONZERO,
          message: expect.stringMatching(/overloaded right now.*Retry/i),
          retryable: true,
        }),
      ]);
    }
    expect(errorFor('You have hit your limit, resets at 5pm')).toEqual([
      expect.objectContaining({ code: ERROR_CODES.CLI_SUBSCRIPTION_CAP }),
    ]);
  });

  it('parses tests/fixtures/agy/basic.ndjson across init, reasoning, text, rate_limit, usage, and result', () => {
    const lines = readFixtureLines('agy', 'basic.ndjson');
    const allEvents: AdapterEvent[] = [];
    let streamedText = '';
    let streamedThinking = '';

    for (const line of lines) {
      const parsed = parseAgyNdjsonLine(line, {
        hasStreamedText: streamedText.length > 0,
        hasStreamedThinking: streamedThinking.length > 0,
      });
      for (const ev of parsed) {
        allEvents.push(ev);
        if (ev.type === 'text_delta') streamedText += ev.text;
        if (ev.type === 'thinking_delta') streamedThinking += ev.text;
      }
    }

    expect(allEvents.find((e) => e.type === 'init')).toEqual({
      type: 'init',
      provider: 'antigravity',
      transport: 'cli-oneshot',
      model: 'gemini-2.5-pro',
    });

    const rateEvents = allEvents.filter(
      (e): e is Extract<AdapterEvent, { type: 'rate_limit' }> => e.type === 'rate_limit',
    );
    expect(rateEvents).toHaveLength(2);
    expect(rateEvents[0]).toMatchObject({ status: 'allowed', resetsAtMs: 1770000100 * 1000 });
    expect(rateEvents[1]).toMatchObject({ status: 'limited', resetsAtMs: 1770007200 * 1000 });

    expect(streamedThinking).toBe('Checking WAL journal isolation guarantees...');
    expect(streamedText).toBe(
      'In WAL mode, readers see a consistent snapshot while writers append to the write-ahead log.',
    );

    const usageEvents = allEvents.filter(
      (e): e is Extract<AdapterEvent, { type: 'usage' }> => e.type === 'usage',
    );
    expect(
      usageEvents.some(
        (u) =>
          u.usage.inputTokens === 96 &&
          u.usage.outputTokens === 31 &&
          u.usage.cachedTokens === 16 &&
          u.usage.costUsd === 0.0012,
      ),
    ).toBe(true);

    // RESOURCE_EXHAUSTED error classifies as CLI_SUBSCRIPTION_CAP
    const quotaErr = parseAgyNdjsonLine(
      JSON.stringify({
        type: 'error',
        error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', resetsAt: 1770010000 },
      }),
    );
    expect(quotaErr).toEqual([
      expect.objectContaining({
        type: 'error',
        code: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
        resetsAtMs: 1770010000 * 1000,
        retryable: false,
      }),
    ]);
  });

  it('parses agy 1.6.4 event-keyed init / step_update / result frames without duplicating streamed text', () => {
    const lines = [
      JSON.stringify({
        event: 'init',
        conversation_id: '00000000-0000-4000-8000-000000000001',
        init: {
          model: 'gemini-4-hydrogen-low',
          cwd: '/tmp/sandbox',
          tools: [],
          permission_mode: 'request-review',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: '00000000-0000-4000-8000-000000000001',
          step_index: 0,
          state: 'DONE',
          step_type: 'user_input',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: '00000000-0000-4000-8000-000000000001',
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'OK',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: '00000000-0000-4000-8000-000000000001',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: '\n',
          duration_seconds: 2.55,
          usage: {
            input_tokens: 12935,
            output_tokens: 24,
            thinking_tokens: 22,
            cache_read_tokens: 0,
            total_tokens: 12959,
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: '00000000-0000-4000-8000-000000000001',
          status: 'SUCCESS',
          response: 'OK\n',
          duration_seconds: 2.59,
          num_turns: 1,
          usage: {
            input_tokens: 12935,
            output_tokens: 24,
            thinking_tokens: 22,
            cache_read_tokens: 0,
            total_tokens: 12959,
          },
        },
      }),
    ];

    const allEvents: AdapterEvent[] = [];
    let streamedText = '';
    for (const line of lines) {
      const parsed = parseAgyNdjsonLine(line, {
        hasStreamedText: streamedText.length > 0,
      });
      for (const ev of parsed) {
        allEvents.push(ev);
        if (ev.type === 'text_delta') streamedText += ev.text;
      }
    }

    expect(allEvents.find((e) => e.type === 'init')).toEqual({
      type: 'init',
      provider: 'antigravity',
      transport: 'cli-oneshot',
      model: 'gemini-4-hydrogen-low',
    });
    expect(streamedText).toBe('OK\n');
    expect(allEvents.filter((e) => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: 'OK' },
      { type: 'text_delta', text: '\n' },
    ]);

    const usageEvents = allEvents.filter(
      (e): e is Extract<AdapterEvent, { type: 'usage' }> => e.type === 'usage',
    );
    expect(usageEvents.length).toBeGreaterThanOrEqual(1);
    expect(usageEvents[0]).toMatchObject({
      type: 'usage',
      usage: { inputTokens: 12935, outputTokens: 24, cachedTokens: 0 },
    });

    // Result-only streams still surface `response` when no text_delta arrived.
    const resultOnly = parseAgyNdjsonLine(lines[4]!, { hasStreamedText: false });
    expect(resultOnly).toEqual([
      {
        type: 'usage',
        usage: { inputTokens: 12935, outputTokens: 24, cachedTokens: 0 },
      },
      { type: 'text_delta', text: 'OK\n' },
    ]);
  });

  it('builds agy 1.6.4 argv with --print-timeout <N>s and --print=<prompt>', () => {
    const args = buildAgyCliArgs({
      model: 'gemini-4-hydrogen-low',
      printTimeoutSec: 180,
      prompt: 'Reply with OK',
    });
    expect(args).toEqual([
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--print-timeout',
      '180s',
      '--model',
      'gemini-4-hydrogen-low',
      '--print=Reply with OK',
    ]);
    expect(args).not.toContain('-p');
    expect(args[args.indexOf('--print-timeout') + 1]).toBe('180s');
    expect(args[args.indexOf('--print-timeout') + 1]).not.toBe('180');
  });

  it('keeps a leading-dash prompt as a single --print= argument', () => {
    const prompt = buildAgyPrintPrompt({ prompt: '--help', systemPrompt: '' });
    const args = buildAgyCliArgs({
      model: 'gemini-4-hydrogen-low',
      printTimeoutSec: 180,
      prompt,
    });
    expect(prompt).toBe('--help');
    expect(args.at(-1)).toBe('--print=--help');
    expect(args).not.toContain('--help');
    expect(args).not.toContain('-p');
  });

  it('parses tests/fixtures/grok/basic.ndjson across thought, text, usage, and end', () => {
    const lines = readFixtureLines('grok', 'basic.ndjson');
    const allEvents: AdapterEvent[] = [];
    let streamedText = '';
    let streamedThinking = '';

    for (const line of lines) {
      const parsed = parseGrokNdjsonLine(line, {
        hasStreamedText: streamedText.length > 0,
        hasStreamedThinking: streamedThinking.length > 0,
      });
      for (const ev of parsed) {
        allEvents.push(ev);
        if (ev.type === 'text_delta') streamedText += ev.text;
        if (ev.type === 'thinking_delta') streamedThinking += ev.text;
      }
    }

    expect(allEvents.filter((e) => e.type === 'error')).toEqual([]);
    expect(streamedThinking).toBe('Comparing rollback journal with WAL append semantics.');
    expect(streamedText).toBe(
      'WAL decouples readers from writers so read queries proceed concurrently.',
    );

    const usageEvents = allEvents.filter(
      (e): e is Extract<AdapterEvent, { type: 'usage' }> => e.type === 'usage',
    );
    expect(
      usageEvents.some(
        (u) =>
          u.usage.inputTokens === 72 &&
          u.usage.outputTokens === 28 &&
          u.usage.cachedTokens === 12,
      ),
    ).toBe(true);

    const authErr = parseGrokNdjsonLine(
      JSON.stringify({ type: 'error', error: 'Unauthorized: please run grok login' }),
    );
    expect(authErr).toEqual([
      expect.objectContaining({ type: 'error', code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false }),
    ]);
  });
});

// =============================================================================
// 2. Real Subprocess Tests (`runNdjsonProcess`)
// =============================================================================

describe('runNdjsonProcess subprocess contract', () => {
  it('handles split multi-byte UTF-8 chunks, split JSON lines, and malformed lines safely', async () => {
    const cwd = makeTempDir('ai-collab-utf8-');
    // Child splits a 4-byte emoji UTF-8 sequence across two stdout writes AND emits a malformed line
    const childScript = `
      const line1 = Buffer.from(JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello 🚀 café 日本語' } }
      }) + '\\n', 'utf8');
      const emojiIdx = line1.indexOf(Buffer.from('🚀', 'utf8'));
      // Split right in the middle of the 4-byte emoji sequence!
      process.stdout.write(line1.subarray(0, emojiIdx + 2));
      setTimeout(() => {
        process.stdout.write(line1.subarray(emojiIdx + 2));
        process.stdout.write('malformed non-json noise line\\n');
        const line2 = JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' — done!' } }
        });
        process.stdout.write(line2.slice(0, 15));
        setTimeout(() => {
          process.stdout.write(line2.slice(15) + '\\n');
        }, 15);
      }, 15);
    `;

    const lines: string[] = [];
    let exitEvent: Extract<ProcessStreamEvent, { type: 'exit' }> | undefined;

    for await (const ev of runNdjsonProcess({
      command: process.execPath,
      args: ['-e', childScript],
      cwd,
      prompt: 'ignored',
      runId: 'run-utf8',
      provider: 'claude',
      wallTimeoutMs: 5000,
      stallTimeoutMs: 2000,
    })) {
      if (ev.type === 'line') {
        lines.push(ev.line);
      } else {
        exitEvent = ev;
      }
    }

    expect(exitEvent?.terminationReason).toBe('completed');
    expect(exitEvent?.code).toBe(0);
    expect(lines).toHaveLength(3);

    // Feed all lines (including the malformed line) through parseClaudeNdjsonLine
    let text = '';
    for (const line of lines) {
      for (const ev of parseClaudeNdjsonLine(line)) {
        if (ev.type === 'text_delta') text += ev.text;
      }
    }
    expect(text).toBe('Hello 🚀 café 日本語 — done!');
    expect(text).not.toContain('\uFFFD');
  });

  it('delivers prompt strictly via stdin (never argv) and scrubs parent env secrets', async () => {
    const cwd = makeTempDir('ai-collab-env-');
    const prevSecret = process.env.SECRET_KEY;
    const prevSessionSecret = process.env.SESSION_SECRET;
    process.env.SECRET_KEY = 'top-secret-parent-env-value';
    process.env.SESSION_SECRET = 'top-secret-session-value';

    const promptText = '--inject-flag $(whoami) stdin-only-prompt-payload';

    try {
      // Direct unit check on buildScrubbedEnv
      const envObj = buildScrubbedEnv({ GROK_SUBAGENTS: '0' });
      expect(envObj.SECRET_KEY).toBeUndefined();
      expect(envObj.SESSION_SECRET).toBeUndefined();
      expect(envObj.GROK_SUBAGENTS).toBe('0');

      const childScript = `
        let buf = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => { buf += c; });
        process.stdin.on('end', () => {
          process.stdout.write(JSON.stringify({
            stdin: buf,
            argv: process.argv,
            hasSecretKey: Object.prototype.hasOwnProperty.call(process.env, 'SECRET_KEY'),
            hasSessionSecret: Object.prototype.hasOwnProperty.call(process.env, 'SESSION_SECRET'),
            grokSubagents: process.env.GROK_SUBAGENTS ?? null,
          }) + '\\n');
        });
      `;

      const lines: string[] = [];
      let exitEvent: Extract<ProcessStreamEvent, { type: 'exit' }> | undefined;
      for await (const ev of runNdjsonProcess({
        command: process.execPath,
        args: ['-e', childScript, '--', '--safe-arg'],
        cwd,
        prompt: promptText,
        runId: 'run-env',
        provider: 'grok',
        extraEnv: { GROK_SUBAGENTS: '0' },
        wallTimeoutMs: 5000,
        stallTimeoutMs: 2000,
      })) {
        if (ev.type === 'line') lines.push(ev.line);
        else exitEvent = ev;
      }

      expect(exitEvent?.code).toBe(0);
      expect(lines).toHaveLength(1);
      const report = JSON.parse(lines[0]!) as {
        stdin: string;
        argv: string[];
        hasSecretKey: boolean;
        hasSessionSecret: boolean;
        grokSubagents: string | null;
      };

      expect(report.stdin).toBe(promptText);
      expect(report.argv.join(' ')).not.toContain('stdin-only-prompt-payload');
      expect(report.argv.join(' ')).not.toContain('--inject-flag');
      expect(report.hasSecretKey).toBe(false);
      expect(report.hasSessionSecret).toBe(false);
      expect(report.grokSubagents).toBe('0');
    } finally {
      if (prevSecret === undefined) delete process.env.SECRET_KEY;
      else process.env.SECRET_KEY = prevSecret;
      if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSessionSecret;
    }
  });

  it('reaps BOTH detached child AND sleeping grandchild via -pgid on AbortController abort', async () => {
    const cwd = makeTempDir('ai-collab-pgid-');
    const controller = new AbortController();

    const childScript = `
      const { spawn } = require('node:child_process');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: 'ignore',
        detached: false,
      });
      process.stdout.write(JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }) + '\\n');
      setTimeout(() => {}, 30000);
    `;

    let childPid = 0;
    let grandchildPid = 0;
    let exitEvent: Extract<ProcessStreamEvent, { type: 'exit' }> | undefined;

    try {
      for await (const ev of runNdjsonProcess({
        command: process.execPath,
        args: ['-e', childScript],
        cwd,
        prompt: '',
        runId: 'run-pgid',
        provider: 'claude',
        wallTimeoutMs: 10000,
        stallTimeoutMs: 10000,
        killGraceMs: 500,
        signal: controller.signal,
      })) {
        if (ev.type === 'line') {
          const parsed = JSON.parse(ev.line) as { childPid: number; grandchildPid: number };
          childPid = parsed.childPid;
          grandchildPid = parsed.grandchildPid;
          expect(childPid).toBeGreaterThan(1);
          expect(grandchildPid).toBeGreaterThan(1);
          expect(isPidAlive(childPid)).toBe(true);
          expect(isPidAlive(grandchildPid)).toBe(true);
          controller.abort();
        } else {
          exitEvent = ev;
        }
      }

      expect(exitEvent?.terminationReason).toBe('aborted');
      expect(await waitForPidExit(childPid, 2500)).toBe(true);
      expect(await waitForPidExit(grandchildPid, 2500)).toBe(true);
    } finally {
      // Defensive cleanup if assertion fails
      for (const pid of [grandchildPid, childPid]) {
        if (pid > 1 && isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already dead
          }
        }
      }
    }
  });

  it('distinguishes inactivity stall_timeout from overall wall_timeout', async () => {
    const cwd = makeTempDir('ai-collab-timeouts-');

    // 1. Stall timeout: emits one line then goes silent; triggers stallTimeoutMs well before wallTimeoutMs
    const stallScript = `
      process.stdout.write('{"type":"init"}\\n');
      setTimeout(() => {}, 10000);
    `;
    let stallExit: Extract<ProcessStreamEvent, { type: 'exit' }> | undefined;
    for await (const ev of runNdjsonProcess({
      command: process.execPath,
      args: ['-e', stallScript],
      cwd,
      prompt: '',
      runId: 'run-stall',
      provider: 'claude',
      wallTimeoutMs: 5000,
      stallTimeoutMs: 250,
      killGraceMs: 300,
    })) {
      if (ev.type === 'exit') stallExit = ev;
    }
    expect(stallExit?.terminationReason).toBe('stall_timeout');
    expect(stallExit!.durationMs).toBeLessThan(3000);

    // 2. Wall-clock timeout: emits output every 60ms so stall timer keeps resetting, hits wallTimeoutMs.
    // On a busy computer the program alone can need a second to start.
    const wallScript = `
      const iv = setInterval(() => {
        process.stdout.write('{"type":"tick"}\\n');
      }, 60);
      setTimeout(() => clearInterval(iv), 10000);
    `;
    let wallExit: Extract<ProcessStreamEvent, { type: 'exit' }> | undefined;
    let tickCount = 0;
    for await (const ev of runNdjsonProcess({
      command: process.execPath,
      args: ['-e', wallScript],
      cwd,
      prompt: '',
      runId: 'run-wall',
      provider: 'claude',
      wallTimeoutMs: 5000,
      stallTimeoutMs: 4000,
      killGraceMs: 300,
    })) {
      if (ev.type === 'line') tickCount += 1;
      if (ev.type === 'exit') wallExit = ev;
    }
    expect(tickCount).toBeGreaterThanOrEqual(2);
    expect(wallExit?.terminationReason).toBe('wall_timeout');
  });
});

// =============================================================================
// 3. Seatbelt Parameter Generation, Path Canonicalization & External Sandbox Checks
// =============================================================================

describe('seatbelt helpers', () => {
  it('canonicalizes existing symlinked paths and non-existent leaf paths via realpathSync', () => {
    const base = makeTempDir('ai-collab-canon-');
    const realTarget = path.join(base, 'real-dir');
    const linkPath = path.join(base, 'link-dir');
    fs.mkdirSync(realTarget, { mode: 0o700 });
    fs.symlinkSync(realTarget, linkPath);

    const expectedReal = fs.realpathSync(realTarget);
    expect(canonicalizePath(linkPath)).toBe(expectedReal);

    // Non-existent nested leaf beneath a symlink resolves ancestor symlink cleanly
    const futureLeaf = path.join(linkPath, 'nonexistent-child', 'leaf');
    expect(canonicalizePath(futureLeaf)).toBe(path.join(expectedReal, 'nonexistent-child', 'leaf'));
  });

  it('ensureExternalSandboxDir creates 0700 external dir and rejects symlinks and repo-interior paths', () => {
    const base = makeTempDir('ai-collab-sbx-');
    const validDir = path.join(base, 'sandbox');

    const created = ensureExternalSandboxDir(validDir);
    expect(created).toBe(fs.realpathSync(validDir));
    const mode = fs.statSync(created).mode & 0o777;
    expect(mode).toBe(0o700);

    // Reject symlink sandbox path
    const symlinkSandbox = path.join(base, 'sandbox-link');
    fs.symlinkSync(validDir, symlinkSandbox);
    expect(() => ensureExternalSandboxDir(symlinkSandbox)).toThrow(AppError);
    try {
      ensureExternalSandboxDir(symlinkSandbox);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe(ERROR_CODES.SANDBOX_ERROR);
    }

    // Reject repo-interior path
    const repoInterior = path.join(process.cwd(), 'forbidden-interior-sandbox');
    expect(() => ensureExternalSandboxDir(repoInterior)).toThrow(AppError);
    try {
      ensureExternalSandboxDir(repoInterior);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe(ERROR_CODES.SANDBOX_ERROR);
    }
  });

  it('buildSeatbeltParams and wrapWithSeatbelt isolate sibling provider dirs and use -f / -D flags', async () => {
    const base = makeTempDir('ai-collab-sbparams-');
    const homeDir = path.join(base, 'fake-home');
    const sandboxDir = path.join(base, 'sandbox');
    const appDataDir = path.join(base, 'data');
    const repoDir = path.join(base, 'repo');
    const tmpDir = path.join(base, 'tmp');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(sandboxDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const realHome = fs.realpathSync(homeDir);
    const realData = fs.realpathSync(appDataDir);

    const claudeParams = buildSeatbeltParams({
      provider: 'claude',
      homeDir,
      sandboxDir,
      appDataDir,
      repoDir,
      tmpDir,
      providerWriteDir: path.join(homeDir, '.claude'),
    });
    expect(claudeParams.DENY_SIBLING_1).toBe(path.join(realData, 'grok-home'));
    expect(claudeParams.DENY_SIBLING_2).toBe(path.join(realData, 'antigravity-home'));
    expect(claudeParams.PROVIDER_AUTH_DIR).toBe(path.join(realHome, '.claude'));

    const grokParams = buildSeatbeltParams({
      provider: 'grok',
      homeDir,
      sandboxDir,
      appDataDir,
      repoDir,
      tmpDir,
      providerWriteDir: path.join(appDataDir, 'grok-home'),
    });
    expect(grokParams.DENY_SIBLING_1).toBe(path.join(realData, 'claude-home'));
    expect(grokParams.DENY_SIBLING_2).toBe(path.join(realData, 'antigravity-home'));
    expect(grokParams.PROVIDER_AUTH_DIR).toBe(path.join(realData, 'grok-home'));

    // Reject PROVIDER_WRITE_DIR === APP_DATA_DIR
    expect(() =>
      buildSeatbeltParams({
        provider: 'grok',
        homeDir,
        sandboxDir,
        appDataDir,
        repoDir,
        tmpDir,
        providerWriteDir: appDataDir,
      }),
    ).toThrow(AppError);

    // wrapWithSeatbelt in strict mode with available probe uses -f and -D (never -p)
    const wrapped = await wrapWithSeatbelt({
      mode: 'strict',
      binary: '/usr/bin/env',
      argv: ['--version'],
      provider: 'claude',
      homeDir,
      sandboxDir,
      appDataDir,
      repoDir,
      tmpDir,
      providerWriteDir: path.join(homeDir, '.claude'),
      probeResult: { available: true },
    });
    expect(wrapped.sandboxed).toBe(true);
    expect(wrapped.command).toBe('/usr/bin/sandbox-exec');
    expect(wrapped.args[0]).toBe('-f');
    expect(wrapped.args[1]).toMatch(/cli-chat\.sb$/);
    expect(wrapped.args).not.toContain('-p');
    expect(wrapped.args).toContain(`SANDBOX_DIR=${fs.realpathSync(sandboxDir)}`);
    expect(wrapped.args.slice(-3)).toEqual(['--', '/usr/bin/env', '--version']);

    // Strict mode throws when Seatbelt unavailable; auto mode falls back cleanly
    await expect(
      wrapWithSeatbelt({
        mode: 'strict',
        binary: '/usr/bin/env',
        argv: ['--version'],
        provider: 'claude',
        homeDir,
        sandboxDir,
        appDataDir,
        repoDir,
        tmpDir,
        providerWriteDir: path.join(homeDir, '.claude'),
        probeResult: { available: false, reason: 'nested sandbox exit 71' },
      }),
    ).rejects.toThrow(AppError);

    const autoFallback = await wrapWithSeatbelt({
      mode: 'auto',
      binary: '/usr/bin/env',
      argv: ['--version'],
      provider: 'claude',
      homeDir,
      sandboxDir,
      appDataDir,
      repoDir,
      tmpDir,
      providerWriteDir: path.join(homeDir, '.claude'),
      probeResult: { available: false, reason: 'nested sandbox exit 71' },
    });
    expect(autoFallback).toEqual({
      command: '/usr/bin/env',
      args: ['--version'],
      sandboxed: false,
      reason: 'nested sandbox exit 71',
    });
  });
});
