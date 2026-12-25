import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { loadConfig } from '../src/server/config.js';
import { resolveBinaryOnPath } from '../src/server/adapters/process-runner.js';

function usage(): string {
  return (
    'Usage: npm run grok:login\n' +
    'Runs `grok login` with GROK_HOME isolated to <dataDir>/grok-home so ~/.grok stays untouched.\n'
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(usage());
    return;
  }

  const config = loadConfig();
  const grokHome = config.paths.grokHomeDir;
  fs.mkdirSync(grokHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(grokHome, 0o700);

  const grokBin = resolveBinaryOnPath(config.providers.grok.bin);
  if (!grokBin) {
    throw new Error(
      `Grok CLI binary "${config.providers.grok.bin}" was not found on PATH. Install grok, then retry.`,
    );
  }

  process.stdout.write(`Starting grok login with isolated GROK_HOME=${grokHome}\n`);

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(grokBin, ['login', ...argv], {
      stdio: 'inherit',
      env: {
        ...process.env,
        GROK_HOME: grokHome,
        GROK_SUBAGENTS: '0',
      },
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`grok:login error: ${msg}\n`);
  process.exit(1);
});
