import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { isOlder } from '../src/server/machines/allowed.js';
import { MSB_VERSION, PROGRAMS } from '../src/server/machines/prepare.js';

/**
 * Compares what microsandbox says about itself with what somebody has already read. `.github/workflows/workspace-program.yml`
 * runs it once a week. It only reads, and whatever it finds is for a person to decide.
 */
const LIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.github/microsandbox.json');
const NOTICES = 'https://api.github.com/repos/superradcompany/microsandbox/security-advisories?state=published&per_page=100';
const NPM = 'https://registry.npmjs.org';

const KnownSchema = z.strictObject({ newest: z.string(), notices: z.array(z.string()) });
const NoticesSchema = z.array(z.object({ ghsa_id: z.string(), severity: z.string().nullable(), summary: z.string() }));
const VersionsSchema = z.object({ versions: z.record(z.string(), z.unknown()) });
const PackageSchema = z.object({ deprecated: z.string().optional(), dist: z.object({ integrity: z.string() }) });

export interface Seen {
  notices: unknown;
  /** Everything that npm says about the package of the maker. */
  versions: unknown;
  /** What npm says now about each package that the app loads. Null when it is not there any more. */
  packages: { name: string; sha512: string; now: unknown }[];
}

/** Everything that nobody has read yet, one line each. */
export function whatIsNew(list: unknown, seen: Seen): string[] {
  const known = KnownSchema.parse(list);
  const notices = NoticesSchema.parse(seen.notices);
  // All of them stand on one page. An empty one would look like good news.
  if (notices.length < known.notices.length || notices.length >= 100) throw new Error(`GitHub gave ${notices.length} notices, and ${known.notices.length} are known.`);
  const news = notices
    .filter(({ ghsa_id }) => !known.notices.includes(ghsa_id))
    .map(({ ghsa_id, severity, summary }) => `New security notice ${ghsa_id} (${severity ?? 'no level yet'}): ${oneLine(summary)}`);

  const versions = Object.keys(VersionsSchema.parse(seen.versions).versions).filter((version) => /^\d+\.\d+\.\d+$/.test(version));
  if (!versions.includes(known.newest)) throw new Error(`npm does not know version ${known.newest}.`);
  for (const version of versions) if (isOlder(known.newest, version)) news.push(`New version ${version}. The app loads ${MSB_VERSION}.`);

  for (const { name, sha512, now } of seen.packages) {
    if (now === null) {
      news.push(`${name} ${MSB_VERSION} is not on npm any more. Nobody can prepare workspaces with it.`);
      continue;
    }
    const { deprecated, dist } = PackageSchema.parse(now);
    if (deprecated) news.push(`The maker advises against ${name} ${MSB_VERSION}: ${oneLine(deprecated)}`);
    if (dist.integrity !== `sha512-${sha512}`) news.push(`${name} ${MSB_VERSION} has another fingerprint on npm than in this app.`);
  }
  return news;
}

/** Whatever others write stays one line, and is no command to GitHub. */
const oneLine = (text: string): string => text.replace(/[\s\p{C}]+/gu, ' ').replaceAll('::', ': :').slice(0, 300);

async function read(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}.`);
  return response.json();
}

async function look(): Promise<Seen> {
  const token = process.env.GITHUB_TOKEN;
  const packages = Object.values(PROGRAMS).map(async ({ url, sha512 }) => {
    const name = decodeURIComponent(new URL(url).pathname.slice(1).split('/-/')[0]!);
    return { name, sha512, now: await read(`${NPM}/${name}/${MSB_VERSION}`) };
  });
  return {
    notices: await read(NOTICES, token ? { authorization: `Bearer ${token}` } : {}),
    versions: await read(`${NPM}/microsandbox`),
    packages: await Promise.all(packages),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const news = whatIsNew(JSON.parse(fs.readFileSync(LIST, 'utf8')), await look());
  for (const line of news) console.log(`::error::${line}`);
  if (news.length === 0) console.log('Nothing new about microsandbox.');
  else console.log('Read it, decide, and then write it into .github/microsandbox.json: https://github.com/superradcompany/microsandbox/security/advisories');
  process.exitCode = news.length === 0 ? 0 : 1;
}
