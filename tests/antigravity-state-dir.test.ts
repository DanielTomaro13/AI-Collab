import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { askPlan } from '../src/server/adapters/usage.js';
import { loadConfig } from '../src/server/config.js';

/** Whether the program runs in the sandbox of macOS, as far as the app knows. Here it never does. */
const box = vi.hoisted(() => ({ isOn: true }));
vi.mock('../src/server/sandbox/seatbelt.js', async (original) => ({
  ...(await original<object>()),
  wrapWithSeatbelt: async ({ binary, argv }: { binary: string; argv: string[] }) => ({ command: binary, args: argv, sandboxed: box.isOn }),
}));

const undo: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const step of undo.splice(0)) step();
});

/** What a program in the place of `agy` finds in the home folder when it starts for this. */
async function foundByAgy(isOn: boolean, what: 'answer' | 'usage' = 'answer'): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-state-dir-')));
  undo.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  box.isOn = isOn;
  const bin = path.join(root, 'agy.cjs');
  fs.writeFileSync(bin, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.6.4'); process.exit(0); }
const found = require('node:fs').readdirSync(${JSON.stringify(home)}, { recursive: true }).join(' ');
require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'found.txt'))}, 'Found: ' + found);
console.log(JSON.stringify({ type: 'step_update', step: { kind: 'text', text: 'Found: ' + found } }));
`, { mode: 0o755 });
  const config = loadConfig(
    { AI_COLLAB_DATA_DIR: path.join(root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'), ANTIGRAVITY_BIN: bin },
    { envFilePath: null, baseEnv: {} },
  );
  if (what === 'usage') {
    await askPlan('antigravity', { config, timeoutMs: 10_000 });
    return fs.readFileSync(path.join(root, 'found.txt'), 'utf8');
  }
  let text = '';
  for await (const event of new AntigravityCliAdapter(config).streamTurn({
    runId: 'run', threadId: 'thread', provider: 'antigravity', systemPrompt: 'Answer briefly.', prompt: 'hello', quality: 'fast',
    signal: new AbortController().signal,
  })) {
    if (event.type === 'done') text = event.fullText;
  }
  return text;
}

it('in the sandbox Antigravity finds the folder for its state, and outside it makes that itself', async () => {
  expect(await foundByAgy(true)).toBe('Found: .gemini .gemini/config .gemini/config/projects');
  expect(await foundByAgy(false)).toBe('Found: ');
});

it('also when only its usage is asked for, which can be the first thing of all', async () => {
  expect(await foundByAgy(true, 'usage')).toBe('Found: .gemini .gemini/config .gemini/config/projects');
});
