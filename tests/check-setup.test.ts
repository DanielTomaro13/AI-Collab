import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appAnswers, checkPort, checkService, readService, type Service } from '../scripts/check-service.js';
import { checkTailscale, findTailscale, type CommandResult } from '../scripts/check-tailscale.js';
import type { AppConfig } from '../src/server/config.js';

const MAC = 'your-mac.your-tailnet.ts.net';
const OWNER = 'owner@example.invalid';
const OURS = 'http://127.0.0.1:8787';
const TAILSCALE = { binary: '/bin/tailscale', command: 'tailscale' };

const config = (over: Partial<AppConfig> = {}) =>
  ({
    host: '127.0.0.1',
    port: 8787,
    publicUrl: `https://${MAC}`,
    allowedHosts: [MAC],
    tailscaleAllowedLogins: [OWNER],
    ...over,
  }) as AppConfig;

const said = (stdout: string): CommandResult => ({ ok: true, stdout, stderr: '' });
const failed = (stderr: string): CommandResult => ({ ok: false, stdout: '', stderr, error: 'exit code 1' });
const STATUS = {
  BackendState: 'Running',
  Self: { DNSName: `${MAC}.`, UserID: 1234567890123456 },
  User: { 1234567890123456: { LoginName: OWNER } },
};

/** The answers of the command line. Without `json` it is a version that does not know --json here. */
function tailscale(answers: { status?: object | CommandResult; json?: unknown; text?: string | CommandResult; whois?: object }) {
  const result = (value: unknown) =>
    value && typeof value === 'object' && 'ok' in value ? (value as CommandResult) : said(JSON.stringify(value));
  return async (_binary: string, args: string[]): Promise<CommandResult> => {
    if (args[0] === 'status') return result(answers.status ?? STATUS);
    if (args[0] === 'whois') return answers.whois && args[2] === '100.64.0.1' ? result(answers.whois) : failed('peer not found');
    if (args.includes('--json')) return 'json' in answers ? result(answers.json) : failed('flag provided but not defined: -json');
    return typeof answers.text === 'string' ? said(answers.text) : (answers.text ?? failed('no'));
  };
}
const check = async (answers: Parameters<typeof tailscale>[0], over: Partial<AppConfig> = {}) => {
  const checks = await checkTailscale(config(over), tailscale(answers), TAILSCALE);
  return Object.fromEntries(checks.map((one) => [one.name, one]));
};
const web = (key: string, target: string) => ({ [key]: { Handlers: { '/': { Proxy: target } } } });

describe('doctor: Tailscale', () => {
  const privately = { TCP: { 443: { HTTPS: true } }, Web: web(`${MAC}:443`, OURS) };

  it.each([
    ['JSON', { json: privately }],
    ['text', { text: `https://${MAC} (tailnet only)\n|-- / proxy ${OURS}\n` }],
    ['a command that is still open in a terminal', { json: { Foreground: { abc: privately } } }],
  ])('passes when only the own devices can open it (%s)', async (_form, answers) => {
    const checks = await check(answers);
    expect(Object.values(checks).map((one) => one.status)).toEqual(['pass', 'pass', 'pass', 'pass', 'pass']);
    expect(checks['Tailscale Serve']!.summary).toContain(`https://${MAC}`);
  });

  it.each([
    ['{}', { json: {} }],
    ['null', { json: null }],
    ['text', { text: 'No serve config\n' }],
  ])('says how to open it when nothing is set up (%s)', async (_form, answers) => {
    const checks = await check(answers);
    expect(checks['Tailscale Funnel Guard']!.status).toBe('pass');
    expect(checks['Tailscale Serve']).toMatchObject({ status: 'warn', detail: `Run: tailscale serve --bg ${OURS}` });
  });

  it.each([
    ['JSON', { json: { ...privately, AllowFunnel: { [`${MAC}:443`]: true } } }],
    ['text', { text: `\n# Funnel on:\n#     - https://${MAC}\n\nhttps://${MAC} (Funnel on)\n|-- / proxy ${OURS}\n` }],
  ])('fails when the internet can open it, and names both commands (%s)', async (_form, answers) => {
    const funnel = (await check(answers))['Tailscale Funnel Guard']!;
    expect(funnel.status).toBe('fail');
    expect(funnel.detail!.split('\n').slice(1)).toEqual(['tailscale funnel --https=443 off', `tailscale serve --bg ${OURS}`]);
  });

  const beside = {
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
    Web: { ...web(`${MAC}:443`, 'http://127.0.0.1:3000'), ...web(`${MAC}:8443`, OURS) },
    AllowFunnel: { [`${MAC}:443`]: true },
  };
  const besideText = `# Funnel on:\n#     - https://${MAC}\n\nhttps://${MAC} (Funnel on)\n|-- / proxy http://127.0.0.1:3000\n\nhttps://${MAC}:8443 (tailnet only)\n|-- / proxy ${OURS}\n`;
  it.each([
    ['JSON', { json: beside }],
    ['text', { text: besideText }],
  ])('only mentions another app that is open to the internet (%s)', async (_form, answers) => {
    const right = { publicUrl: `https://${MAC}:8443`, allowedHosts: [`${MAC}:8443`] };
    const checks = await check(answers, right);
    expect(checks['Tailscale Funnel Guard']).toMatchObject({ status: 'warn', summary: expect.stringContaining('port 443). AI-Collab is not') });
    expect(checks['Tailscale Funnel Guard']!.detail).not.toContain(' off');
    expect(Object.values(checks).filter((one) => one.status !== 'pass')).toHaveLength(1);
    // The lines in .env need the port as well.
    expect((await check(answers))['.env AI_COLLAB_PUBLIC_URL']!.detail).toContain(`AI_COLLAB_PUBLIC_URL=https://${MAC}:8443`);
  });

  it.each([
    ['one', { Web: web(`${MAC}:443`, 'http://127.0.0.1:3000') }, 8443],
    ['a program that is no website', { TCP: { 443: { TCPForward: '127.0.0.1:22' } } }, 8443],
    ['two', { Web: { ...web(`${MAC}:443`, 'http://127.0.0.1:3000'), ...web(`${MAC}:8443`, 'http://127.0.0.1:87870') } }, 10000],
  ])('suggests a port that is free beside other apps (%s)', async (_count, json, port) => {
    const serve = (await check({ json }))['Tailscale Serve']!;
    expect(serve.status).toBe('warn');
    expect(serve.detail).toContain(`tailscale serve --bg --https=${port} ${OURS}`);
  });

  it.each([
    ['are empty', { publicUrl: null, allowedHosts: [] }],
    ['have no port', {}],
  ])('names the lines for .env with the port that is free, when another app has 443 and they %s', async (_how, lines) => {
    const checks = await check({ json: { Web: web(`${MAC}:443`, 'http://127.0.0.1:3000') } }, lines);
    expect(checks['Tailscale Serve']!.detail).toContain('--https=8443');
    expect(checks['.env ALLOWED_HOSTS']).toMatchObject({ status: 'warn', detail: `Right for this Mac: ALLOWED_HOSTS=${MAC}:8443` });
    expect(checks['.env AI_COLLAB_PUBLIC_URL']).toMatchObject({ status: 'warn', detail: expect.stringContaining(`=https://${MAC}:8443\n`) });
  });

  it.each([
    ['only a local address', OURS, 443, []],
    ['only a local address, beside another app', OURS, 8443, [443]],
    ['a port of its own, which is free', `https://${MAC}:8443`, 8443, []],
    ['a port of its own, which another app has', `https://${MAC}:8443`, 10000, [443, 8443]],
  ])('names one and the same port everywhere when .env has %s', async (_what, publicUrl, port, taken) => {
    const json = { Web: Object.assign({}, ...taken.map((one) => web(`${MAC}:${one}`, 'http://127.0.0.1:3000'))) as object };
    const host = port === 443 ? MAC : `${MAC}:${port}`;
    const checks = await check({ json }, { publicUrl, allowedHosts: [] });
    expect(checks['Tailscale Serve']!.detail).toContain(`serve --bg ${port === 443 ? '' : `--https=${port} `}${OURS}`);
    expect(checks['.env ALLOWED_HOSTS']!.detail).toContain(`ALLOWED_HOSTS=${host}`);
    const address = checks['.env AI_COLLAB_PUBLIC_URL']!;
    if (publicUrl === `https://${host}`) expect(address.status).toBe('pass');
    else expect(address.detail).toMatch(new RegExp(`=https://${host}\n`));
  });

  it('notices an address under an old name of this Mac, and one without https', async () => {
    const old = await check({ json: { Web: web('example.ts.net:443', OURS) } });
    expect(old['Tailscale Serve']).toMatchObject({ status: 'warn', summary: expect.stringContaining('another name') });
    const plain = await check({ json: { TCP: { 80: { HTTP: true } }, Web: web(`${MAC}:80`, OURS) } });
    expect(plain['Tailscale Serve']!.status).toBe('warn');
    const plainText = await check({ text: `http://${MAC} (tailnet only)\n|-- / proxy ${OURS}\n` });
    expect(plainText['Tailscale Serve']!.status).toBe('warn');
  });

  it.each([
    ['NeedsLogin', 'is not signed in'],
    ['Stopped', 'is switched off'],
  ])('says so when Tailscale is not on (%s)', async (BackendState, words) => {
    const checks = await check({ status: { BackendState }, json: null });
    expect(checks.Tailscale).toMatchObject({ status: 'warn', summary: expect.stringContaining(words) });
    expect(checks).not.toHaveProperty('Tailscale Serve');
  });

  it('says so when Tailscale does not answer or is not there', async () => {
    const none = failed('failed to connect to local Tailscale service; is Tailscale running?');
    const silent = await check({ status: none, json: none, text: none });
    expect(silent.Tailscale).toMatchObject({ status: 'warn', detail: expect.stringContaining('failed to connect') });
    const missing = await checkTailscale(config(), tailscale({}), null);
    expect(missing[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('tailscale.com/download') });
    expect(missing.slice(1).map((one) => one.summary)).toEqual(['filled in', 'filled in', 'filled in']);
  });

  it('finds the program inside the Mac app when the command is not switched on', () => {
    const app = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-tailscale-')), 'Tailscale');
    vi.stubEnv('PATH', path.dirname(app) + '/none');
    try {
      expect(findTailscale(app)).toBeNull();
      fs.writeFileSync(app, '', { mode: 0o755 });
      expect(findTailscale(app)).toEqual({ binary: app, command: app });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(path.dirname(app), { recursive: true });
    }
  });

  it.each([
    ['are empty', { publicUrl: null, allowedHosts: [], tailscaleAllowedLogins: [] }],
    ['are cut off as in the table of `tailscale status`', { publicUrl: 'https://your-mac', allowedHosts: ['your-mac'], tailscaleAllowedLogins: ['owner@'] }],
    ['belong to another Mac', { publicUrl: 'https://mac.tailnet.ts.net', allowedHosts: ['mac.tailnet.ts.net'], tailscaleAllowedLogins: ['other@example.invalid'] }],
  ])('names the right lines for .env when they %s', async (_how, lines) => {
    const checks = await check({ json: privately }, lines);
    for (const right of [`TAILSCALE_ALLOWED_LOGINS=${OWNER}`, `ALLOWED_HOSTS=${MAC}`, `AI_COLLAB_PUBLIC_URL=https://${MAC}`]) {
      expect(checks[`.env ${right.split('=')[0]!}`]).toMatchObject({ status: 'warn', detail: expect.stringContaining(right) });
    }
  });

  it.each([
    ['before Tailscale has an address for the app', {}],
    ['while only an old name of the Mac has one', { Web: web('example.ts.net:8443', OURS) }],
  ])('names the right lines for .env %s', async (_when, json) => {
    const checks = await check({ json }, { publicUrl: null, allowedHosts: [], tailscaleAllowedLogins: [] });
    expect(checks['.env ALLOWED_HOSTS']!.detail).toMatch(new RegExp(`ALLOWED_HOSTS=${MAC}$`));
    expect(checks['.env AI_COLLAB_PUBLIC_URL']!.detail).toMatch(new RegExp(`AI_COLLAB_PUBLIC_URL=https://${MAC}\n`));
  });

  it('asks for the account of this Mac when an older Tailscale leaves it out of its status', async () => {
    const status = { BackendState: 'Running', Self: { DNSName: `${MAC}.`, UserID: 1, TailscaleIPs: ['100.64.0.1', 'fd7a::1'] }, User: null };
    const whois = { Node: { Name: `${MAC}.` }, UserProfile: { LoginName: 'Owner@Example.invalid' } };
    const line = '.env TAILSCALE_ALLOWED_LOGINS';
    expect((await check({ status, whois, json: privately }))[line]).toMatchObject({ status: 'pass', summary: 'fits this Mac' });
    const other = await check({ status, whois, json: privately }, { tailscaleAllowedLogins: ['other@example.invalid'] });
    expect(other[line]).toMatchObject({ status: 'warn', detail: expect.stringContaining(`TAILSCALE_ALLOWED_LOGINS=${OWNER}`) });
    expect((await check({ status, json: privately }))[line]!.summary).toBe('filled in');
  });

  it('accepts a second account, and a name that the public address covers', async () => {
    const checks = await check({ json: privately }, { allowedHosts: [], tailscaleAllowedLogins: ['second@example.invalid', OWNER] });
    expect(Object.values(checks).every((one) => one.status === 'pass')).toBe(true);
    expect(checks['.env ALLOWED_HOSTS']).toMatchObject({
      summary: expect.stringContaining('is empty'),
      detail: `Right for this Mac: ALLOWED_HOSTS=${MAC}`,
    });
  });
});

describe('doctor: the service', () => {
  const print = (state: string, more = '') => said(`gui/501/com.ai-collab.server = {\n\tactive count = 1\n\tstate = ${state}\n${more}\n\tspawn type = daemon\n\t\tstate = active\n}`);
  const service = (over: Partial<Service> = {}): Service => ({ loaded: true, state: 'running', lastExitCode: null, ...over });

  it('reads what launchctl says about the service itself', () => {
    expect(readService(print('running'))).toEqual(service());
    expect(readService(print('spawn scheduled', '\tlast exit code = 1'))).toEqual(service({ state: 'spawn scheduled', lastExitCode: '1' }));
    expect(readService(print('running', '\tlast exit code = (never exited)')).lastExitCode).toBeNull();
    expect(readService(failed('Could not find service')).loaded).toBe(false);
  });

  it.each([
    ['is not installed', null, false, 'warn', 'npm run deploy:mac'],
    ['answers', service(), true, 'pass', 'answers'],
    ['is not loaded', service({ loaded: false, state: null }), false, 'fail', './scripts/install-launchd.sh'],
    ['is still starting', service(), false, 'warn', 'is starting'],
    ['was just restarted', service({ state: 'spawn scheduled' }), false, 'warn', 'is starting'],
    ['was just restarted for the second time', service({ state: 'spawn scheduled', lastExitCode: '0' }), false, 'warn', 'is starting'],
    ['starts again and again', service({ state: 'spawn scheduled', lastExitCode: '1' }), false, 'fail', 'ended with code 1'],
    ['no longer finds Node.js', service({ state: 'spawn scheduled', lastExitCode: '78' }), false, 'fail', 'no longer where it was Run: ./scripts/install-launchd.sh'],
  ] as const)('says what is wrong when it %s', (_how, found, answers, status, words) => {
    const result = checkService(found, answers);
    expect(result.status).toBe(status);
    expect(`${result.summary} ${result.detail ?? ''}`).toContain(words);
  });

  let server: http.Server | undefined;
  afterEach(() => server?.close());

  it('tells AI-Collab from another program at its port', async () => {
    let answer = '{"status":"ok"}';
    server = http.createServer((_req, res) => res.end(answer));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const here = config({ port: (server.address() as AddressInfo).port });
    expect(await appAnswers(here)).toBe(true);
    expect(await checkPort(here, service(), true)).toMatchObject({ status: 'pass' });
    answer = 'Hello';
    expect(await appAnswers(here)).toBe(false);
    expect(await checkPort(here, service(), false)).toMatchObject({ status: 'warn', summary: expect.stringContaining('something uses') });
    await new Promise((resolve) => server!.close(resolve));
    expect(await checkPort(here, null, false)).toMatchObject({ status: 'pass', summary: 'free' });
    expect(await checkPort(here, service(), false)).toMatchObject({ status: 'warn', summary: expect.stringContaining('service should') });
  });
});
