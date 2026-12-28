import { spawn } from 'node:child_process';
import { codexProcessEnv, ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import { resolveBinaryOnPath } from '../src/server/adapters/process-runner.js';
import { loadConfig } from '../src/server/config.js';

const USAGE = `Signs AI-Collab in to ChatGPT, through the official Codex CLI. ChatGPT is optional.

  npm run codex:login                    Sign in with the browser on this Mac
  npm run codex:login -- --device-auth   Sign in with a code, from any device
  npm run codex:login -- status          Show whether you are signed in

Signing in again ends the earlier sign-in first, even if you stop halfway.
The sign-in is kept in codex-home inside AI-Collab's data folder. ~/.codex stays untouched.
`;

/** Keys that would put a paid API account in place of the ChatGPT plan. */
const API_ACCOUNT_VARIABLES = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'];

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(USAGE);
    return;
  }

  const config = loadConfig();
  const { bin } = config.providers.codex;
  const codexBin = resolveBinaryOnPath(bin);
  if (!codexBin) {
    throw new Error(
      `The Codex CLI ("${bin}") is not installed. Install it with \`brew install --cask codex\` or ` +
        '`npm install -g @openai/codex`, then run this again. If it is installed in an unusual place, set CODEX_BIN in .env.',
    );
  }

  const { HOME: _isolatedHome, ...codexEnv } = codexProcessEnv(ensureIsolatedCodexHome(config.paths.codexHomeDir));
  // The browser that opens belongs to the owner, so the home folder stays the real one here.
  const env: NodeJS.ProcessEnv = { ...process.env, ...codexEnv };
  for (const name of API_ACCOUNT_VARIABLES) delete env[name];

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(codexBin, ['login', ...argv], { stdio: 'inherit', env });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }
  if (!argv.includes('status')) {
    process.stdout.write('ChatGPT is ready. Go back to AI-Collab and send it a message; no restart is needed.\n');
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`codex:login error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
