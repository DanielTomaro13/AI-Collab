import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { whatIsNew, type Seen } from '../scripts/look-at-microsandbox.js';
import { MSB_VERSION, PROGRAMS } from '../src/server/machines/prepare.js';

const LIST = JSON.parse(fs.readFileSync('.github/microsandbox.json', 'utf8')) as { newest: string; notices: string[] };
const notice = (ghsa_id: string) => ({ ghsa_id, severity: 'high', summary: 'Something\nabout ::it' });
const NAME = '@superradcompany/microsandbox-darwin-arm64';
const seen = (o: Partial<Seen> = {}): Seen => ({
  notices: LIST.notices.map(notice),
  versions: { versions: { '0.6.5': {}, '0.9.0-rc.2': {}, [LIST.newest]: {} } },
  packages: [{ name: NAME, sha512: 'abc', now: { dist: { integrity: 'sha512-abc' } } }],
  ...o,
});

describe('the weekly look at the program', () => {
  it('is quiet as long as everything has been read, also about versions that are not finished', () => {
    expect(whatIsNew(LIST, seen())).toEqual([]);
  });

  it('tells a new notice and a new version', () => {
    const id = 'GHSA-aaaa-bbbb-cccc';
    expect(whatIsNew(LIST, seen({ notices: [notice(id), ...LIST.notices.map(notice)] }))).toEqual([`New security notice ${id} (high): Something about : :it`]);
    expect(whatIsNew(LIST, seen({ versions: { versions: { [LIST.newest]: {}, '0.8.10': {} } } }))).toEqual([`New version 0.8.10. The app loads ${MSB_VERSION}.`]);
  });

  it('tells when what the app loads has gone, has changed, or is not recommended any more', () => {
    const about = (now: unknown): string[] => whatIsNew(LIST, seen({ packages: [{ name: NAME, sha512: 'abc', now }] }));
    expect(about(null)[0]).toContain('not on npm any more');
    expect(about({ dist: { integrity: 'sha512-xyz' } })[0]).toContain('another fingerprint');
    expect(about({ dist: { integrity: 'sha512-abc' }, deprecated: 'yanked' })[0]).toContain('advises against');
  });

  it('does not take an answer without anything in it for good news', () => {
    expect(() => whatIsNew(LIST, seen({ notices: [] }))).toThrow('0 notices');
    expect(() => whatIsNew(LIST, seen({ notices: { message: 'too many questions' } }))).toThrow();
    expect(() => whatIsNew(LIST, seen({ versions: { versions: {} } }))).toThrow('does not know');
  });

  it('knows each notice once, and the version that the app loads', () => {
    expect(LIST.notices).toEqual([...new Set(LIST.notices)].sort());
    for (const id of LIST.notices) expect(id).toMatch(/^GHSA(?:-[0-9a-z]{4}){3}$/);
    expect(LIST.newest).toBe(MSB_VERSION);
    expect(Object.values(PROGRAMS).map(({ url }) => new URL(url).pathname.split('/-/')[0])).toContain(`/${NAME}`);
  });
});

describe('the jobs on GitHub', () => {
  const jobs = Object.fromEntries(['workspace.yml', 'workspace-program.yml'].map((name) => [name, fs.readFileSync(path.join('.github', 'workflows', name), 'utf8')]));

  it.each(Object.keys(jobs))('%s only reads, has no keys, and uses fixed versions of what others made', (name) => {
    const job = jobs[name]!;
    expect(job.match(/^ *permissions:\n(?: +.*\n)+/gm)).toEqual(['permissions:\n  contents: read\n']);
    expect(job).not.toMatch(/secrets\.|pull_request_target|continue-on-error/);
    for (const [, used] of job.matchAll(/uses: (.*)/g)) expect(used).toMatch(/^actions\/[\w-]+@[0-9a-f]{40} # v/);
    expect(job).toMatch(/schedule:\n(?: +#.*\n)* +- cron: "\d+ \d+ \* \* \d"/);
  });

  it('the one with a real workspace cannot be green without real virtualization', () => {
    const job = jobs['workspace.yml']!;
    const [linux, mac] = job.split(/^ {2}mac:\n/m) as [string, string];
    const steps = linux.split(/^ {6}- name: /m).slice(1);
    expect(steps[0]).toMatch(/if \[ ! -c \/dev\/kvm \][\s\S]*exit 1/);
    expect(job).not.toMatch(/^ +if: /m);
    // Without these names its test would be skipped, and nobody would notice.
    const test = fs.readFileSync('tests/real-workspace.test.ts', 'utf8');
    expect(test).toContain('describe.runIf(DIR)');
    expect(steps.at(-1)).toContain('npx vitest run --reporter=verbose tests/real-workspace.test.ts');
    expect(fs.readFileSync('tests/real-workspace-mac.test.ts', 'utf8')).toContain('process.env.AI_COLLAB_REAL_WORKSPACE;');
    expect(mac).toMatch(/AI_COLLAB_REAL_WORKSPACE=.*tests\/real-workspace-mac\.test\.ts\n$/);
    for (const name of ['AI_COLLAB_REAL_WORKSPACE', 'AI_COLLAB_REAL_WORKSPACE_KNOCKS']) {
      expect(test).toContain(`process.env.${name}`);
      expect(steps.at(-1)).toMatch(new RegExp(`\\b${name}=`));
    }
  });
});
