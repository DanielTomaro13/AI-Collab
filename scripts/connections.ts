import { openMacPage } from '../src/server/connections/mac-page.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';

const USAGE = `The services that your agents can use. They can only be connected here, on this Mac.

  npm run connections   Open the page for them in your browser
`;

async function main(): Promise<void> {
  if (process.argv.length > 2) return void process.stdout.write(USAGE);
  const config = loadConfig();
  const db = new DbClient(config.paths.dbPath);
  try {
    const page = await openMacPage({ config, db });
    process.stdout.write(`Open this on your Mac: ${page.url}\n`);
    await page.ended;
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
