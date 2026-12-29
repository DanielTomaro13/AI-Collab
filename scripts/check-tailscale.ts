import fs from 'node:fs';
import { resolveBinaryOnPath } from '../src/server/adapters/process-runner.js';
import type { AppConfig } from '../src/server/config.js';

export interface TailscaleCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  summary: string;
  detail?: string;
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export type RunCommand = (binary: string, args: string[]) => Promise<CommandResult>;

/** The program inside the Mac app. The command `tailscale` has to be switched on there first. */
const MAC_APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** Without this the program inside the Mac app may open its window instead of answering. */
export const TAILSCALE_ENV = { TAILSCALE_BE_CLI: '1' };

export function findTailscale(appBinary = MAC_APP_BINARY): { binary: string; command: string } | null {
  const onPath = resolveBinaryOnPath('tailscale');
  if (onPath) return { binary: onPath, command: 'tailscale' };
  try {
    fs.accessSync(appBinary, fs.constants.X_OK);
    return { binary: appBinary, command: appBinary };
  } catch {
    return null;
  }
}

/** One address that Tailscale passes on to something on this Mac. */
interface Address {
  host: string;
  port: number;
  /** Open to the whole internet, not only to the owner's devices. */
  isPublic: boolean;
  /** Leads to AI-Collab. */
  isOurs: boolean;
}

const asObject = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    // Nothing set up can be printed as `null`.
    return value === null || typeof value === 'object' ? asObject(value) : null;
  } catch {
    return null;
  }
}

function leadsTo(target: unknown, port: number): boolean {
  return typeof target === 'string' && new RegExp(`(^|//)(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}(/|$)`, 'i').test(target);
}

function splitHostPort(key: string): { host: string; port: number } {
  const [, host = key, port = '443'] = /^(.*?)(?::(\d+))?$/.exec(key) ?? [];
  return { host: host.toLowerCase(), port: Number(port) };
}

/** What `tailscale serve status --json` lists, also for commands that still run in a terminal. */
export function addressesInJson(json: Record<string, unknown>, ourPort: number): Address[] {
  const web = asObject(json.Web);
  const tcp = asObject(json.TCP);
  const open = asObject(json.AllowFunnel);
  const keys = new Set([...Object.keys(web), ...Object.keys(open).filter((key) => open[key] === true)]);
  const own = [...keys].map((key) => {
    const { host, port } = splitHostPort(key);
    const handler = asObject(tcp[port]);
    const targets = [
      handler.TCPForward,
      ...Object.values(asObject(asObject(web[key]).Handlers)).map((page) => asObject(page).Proxy),
    ];
    // Without HTTPS the app does not work, so such an address does not count.
    const isOurs = handler.HTTP !== true && targets.some((target) => leadsTo(target, ourPort));
    return { host, port, isPublic: open[key] === true, isOurs };
  });
  const others = Object.keys(tcp)
    .map(Number)
    .filter((port) => !own.some((address) => address.port === port))
    .map((port) => ({ host: '', port, isPublic: false, isOurs: false }));
  const inside = [...Object.values(asObject(json.Foreground)), ...Object.values(asObject(json.Services))];
  return [...own, ...others, ...inside.flatMap((part) => addressesInJson(asObject(part), ourPort))];
}

/** The same from the text of `tailscale serve status`, for versions that print no JSON. */
export function addressesInText(text: string, ourPort: number): Address[] {
  const addresses: Address[] = [];
  let secure = false;
  for (const line of text.split(/\r?\n/)) {
    const head = /^(?:\|-- )?(https?|tcp):\/\/([^\s/:]+)(?::(\d+))?\/?\s+\((.*)\)/i.exec(line.trim());
    if (head) {
      const [, scheme = '', host = '', port, note = ''] = head;
      secure = scheme.toLowerCase() !== 'http';
      addresses.push({
        host: host.toLowerCase(),
        port: port ? Number(port) : secure ? 443 : 80,
        isPublic: /funnel on/i.test(note),
        isOurs: false,
      });
      continue;
    }
    const target = /^\|-(?:-\s+\S+\s+proxy|->)\s+(\S+)/i.exec(line.trim())?.[1];
    const last = addresses.at(-1);
    if (last && secure && leadsTo(target, ourPort)) last.isOurs = true;
  }
  return addresses;
}

interface MacInTailscale {
  /** Null when Tailscale is on, or when it did not say. */
  problem: string | null;
  /** Its full name, such as your-mac.your-tailnet.ts.net. */
  name: string | null;
  login: string | null;
  /** Its own address in Tailscale. */
  ip: string | null;
}

const NOT_KNOWN: MacInTailscale = { problem: null, name: null, login: null, ip: null };

function loginOf(user: unknown): string | null {
  const login = asObject(user).LoginName;
  return typeof login === 'string' && login.includes('@') ? login.toLowerCase() : null;
}

/** Reads `tailscale status --json`. Its form may change, so what is not there counts as not known. */
export function readStatus(result: CommandResult): MacInTailscale {
  const json = result.ok ? parseJson(result.stdout) : null;
  if (!json) return NOT_KNOWN;
  const problems: Record<string, string> = {
    Stopped: 'is switched off',
    NeedsLogin: 'is not signed in',
    NeedsMachineAuth: 'waits until this Mac is approved in the admin console',
  };
  const self = asObject(json.Self);
  const name = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '').toLowerCase() : '';
  // The numbers can be longer than JavaScript keeps exactly, so both sides are read the same way.
  const user = Object.entries(asObject(json.User)).find(([id]) => Number(id) === Number(self.UserID))?.[1];
  const ip: unknown = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs[0] : null;
  return {
    problem: problems[String(json.BackendState)] ?? null,
    name: name.includes('.') ? name : null,
    login: loginOf(user),
    ip: typeof ip === 'string' ? ip : null,
  };
}

function serveCommand(command: string, port: number, ourPort: number): string {
  return `${command} serve --bg ${port === 443 ? '' : `--https=${port} `}http://127.0.0.1:${ourPort}`;
}

function checkFunnel(addresses: Address[], command: string, ourPort: number): TailscaleCheck {
  const name = 'Tailscale Funnel Guard';
  const open = addresses.filter((address) => address.isPublic);
  const ours = open.find((address) => address.isOurs);
  if (ours) {
    return {
      name,
      status: 'fail',
      summary: `Tailscale Funnel opens AI-Collab to the whole internet (port ${ours.port})`,
      detail:
        `Close it, and then open it to your own devices again:\n${command} funnel --https=${ours.port} off\n` +
        serveCommand(command, ours.port, ourPort),
    };
  }
  if (open.length === 0) return { name, status: 'pass', summary: 'AI-Collab is not open to the internet' };
  const ports = [...new Set(open.map((address) => address.port))].sort((a, b) => a - b).join(', ');
  return {
    name,
    status: 'warn',
    summary: `another app on this Mac is open to the internet with Tailscale Funnel (port ${ports}). AI-Collab is not`,
    detail: 'That is fine if you want it. Never use tailscale funnel for AI-Collab.',
  };
}

/** The port in the address in .env. One without https:// is the port of the app itself, or a mistake. */
function portInEnv(config: AppConfig): number | null {
  const port = /^https:/.test(config.publicUrl ?? '') ? new URL(config.publicUrl!).port : '';
  return port ? Number(port) : null;
}

/** Where AI-Collab can be opened beside other apps. The port that the phone may know already comes first. */
function freePort(addresses: Address[], known: number | null): number {
  const taken = new Set(addresses.filter((address) => !address.isOurs).map((address) => address.port));
  return [known ?? 443, 443, 8443, 10_000].find((candidate) => !taken.has(candidate)) ?? 443;
}

function checkServe(addresses: Address[], mac: MacInTailscale, command: string, config: AppConfig): TailscaleCheck {
  const name = 'Tailscale Serve';
  const ours = addresses.filter((address) => address.isOurs);
  const here = ours.find((address) => !mac.name || address.host === mac.name);
  if (here) {
    const address = `https://${here.host}${here.port === 443 ? '' : `:${here.port}`}`;
    return { name, status: 'pass', summary: `AI-Collab is open to your own devices at ${address}` };
  }
  const known = portInEnv(config);
  const port = freePort(addresses, known);
  return {
    name,
    status: 'warn',
    summary: ours[0]
      ? `AI-Collab is only open under another name of this Mac (${ours[0].host}), so your phone cannot reach it`
      : 'AI-Collab is not open to your devices yet, so your phone cannot reach it',
    detail:
      `Run: ${serveCommand(command, port, config.port)}` +
      (port === (known ?? 443)
        ? ''
        : `\nAnother app has port ${known ?? 443}. So :${port} belongs into ALLOWED_HOSTS and AI_COLLAB_PUBLIC_URL in .env as well.`),
  };
}

/** Whether the three lines for the phone in .env are filled in and fit this Mac. */
export function checkEnvLines(config: AppConfig, mac: MacInTailscale, addresses: Address[]): TailscaleCheck[] {
  let url: URL | null = null;
  try {
    url = config.publicUrl === null ? null : new URL(config.publicUrl);
  } catch {
    // Settings are checked when they are read.
  }
  const urlPort = portInEnv(config) ?? 443;
  const open = addresses.filter((address) => address.isOurs && (!mac.name || address.host === mac.name));
  const ours = open.find((address) => address.port === urlPort) ?? open[0];
  const name = mac.name ?? ours?.host ?? null;
  // Without an address yet, the lines name the port that checkServe suggests.
  const port = ours?.port ?? freePort(addresses, portInEnv(config));
  const host = name === null ? null : `${name}${port === 443 ? '' : `:${port}`}`;
  const line = (key: string, problem: string | null, right: string | null, known: boolean): TailscaleCheck =>
    problem === null
      ? { name: `.env ${key}`, status: 'pass', summary: known ? 'fits this Mac' : 'filled in' }
      : {
          name: `.env ${key}`,
          status: 'warn',
          summary: problem,
          detail:
            right === null
              ? 'The README, step 2 of the set-up, says how to find the right value.'
              : `Right for this Mac: ${key}=${right}`,
        };

  const logins = config.tailscaleAllowedLogins;
  const loginProblem =
    logins.length === 0
      ? 'is empty, so your phone is refused'
      : logins.some((login) => !/^[^\s@]+@[^\s@]+$/.test(login))
        ? 'has a name that is not complete. The part after the @ belongs to it'
        : mac.login !== null && !logins.includes(mac.login)
          ? 'does not name the Tailscale account of this Mac. That is right only if your phone uses the account in this line'
          : null;

  const urlProblem =
    url === null
      ? 'is empty, so the QR code leads nowhere'
      : url.protocol !== 'https:'
        ? 'has to start with https://'
        : host !== null && url.host !== host
          ? 'is not the address of this Mac, so the QR code leads nowhere'
          : url.pathname !== '/' || url.search || url.hash
            ? 'has something after the name of the Mac'
            : null;
  // The server also accepts the name in AI_COLLAB_PUBLIC_URL.
  const covered = url !== null && (host === null || url.host === host);
  const hostProblem = covered
    ? null
    : config.allowedHosts.length === 0
      ? 'is empty'
      : host !== null && !config.allowedHosts.includes(host)
        ? 'does not have the name of this Mac, so your phone is refused'
        : null;

  const hosts = line('ALLOWED_HOSTS', hostProblem, host, host !== null);
  if (covered && config.allowedHosts.length === 0) {
    // The installer asks for this line as well, so the value is shown.
    hosts.summary = 'is empty. The name in AI_COLLAB_PUBLIC_URL is enough';
    if (host !== null) hosts.detail = `Right for this Mac: ALLOWED_HOSTS=${host}`;
  }

  const checks = [
    line('TAILSCALE_ALLOWED_LOGINS', loginProblem, mac.login, mac.login !== null),
    hosts,
    line('AI_COLLAB_PUBLIC_URL', urlProblem, host === null ? null : `https://${host}`, host !== null),
  ];
  const last = checks.findLast((check) => check.status !== 'pass');
  if (last) last.detail += '\nAfter a change in .env, restart AI-Collab.';
  return checks;
}

const firstLine = (text: string): string | undefined => text.split(/\r?\n/).find((line) => line.trim())?.trim();

export async function checkTailscale(
  config: AppConfig,
  run: RunCommand,
  found = findTailscale(),
): Promise<TailscaleCheck[]> {
  if (!found) {
    return [
      {
        name: 'Tailscale',
        status: 'warn',
        summary: 'The command tailscale was not found. Without it your phone cannot connect.',
        detail: 'Install Tailscale from https://tailscale.com/download and sign in. Then run this again.',
      },
      ...checkEnvLines(config, NOT_KNOWN, []),
    ];
  }

  const { binary, command } = found;
  const [status, asJson] = await Promise.all([
    run(binary, ['status', '--json', '--peers=false']),
    run(binary, ['serve', 'status', '--json']),
  ]);
  const mac = readStatus(status);
  if (mac.login === null && mac.ip !== null) {
    // Before version 1.100 the status names the account only together with all other devices.
    const whois = await run(binary, ['whois', '--json', mac.ip]);
    mac.login = whois.ok ? loginOf(parseJson(whois.stdout)?.UserProfile) : null;
  }
  const json = asJson.ok ? parseJson(asJson.stdout) : null;
  const asText = json ? null : await run(binary, ['serve', 'status']);
  const addresses = json
    ? addressesInJson(json, config.port)
    : asText?.ok
      ? addressesInText(asText.stdout, config.port)
      : null;
  const lines = checkEnvLines(config, mac, addresses ?? []);

  const funnel = checkFunnel(addresses ?? [], command, config.port);

  if (mac.problem !== null) {
    return [
      {
        name: 'Tailscale',
        status: 'warn',
        summary: `Tailscale ${mac.problem} on this Mac, so your phone cannot connect`,
        detail: 'Open the Tailscale app and put that right. Then run this again.',
      },
      ...(funnel.status === 'fail' ? [funnel] : []),
      ...lines,
    ];
  }
  if (addresses === null) {
    const said = firstLine(`${asText?.stderr ?? ''}\n${asText?.stdout ?? ''}`) ?? asText?.error;
    return [
      {
        name: 'Tailscale',
        status: 'warn',
        summary: 'Tailscale did not answer. Is the Tailscale app open and signed in?',
        ...(said ? { detail: said } : {}),
      },
      ...lines,
    ];
  }
  return [
    funnel,
    checkServe(addresses, mac, command, config),
    ...lines,
  ];
}
