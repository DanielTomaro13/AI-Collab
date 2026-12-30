import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import * as webpush from 'web-push';
import { readExtras } from '../../shared/run-extras.js';
import type { AppConfig } from '../config.js';
import type { PushSubscriptionRecord, Repository } from '../db/repo.js';
import type { OnRunCompleteContext } from '../hooks/registry.js';
import type { Logger } from '../logger.js';
import { DAY_SECONDS, describeRunNews, newsLifetimeSeconds } from './run-news.js';

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

export interface LockScreenSafePushPayload {
  title: string;
  body: string;
  url: string;
  threadId: string | null;
  badge: number;
  unreadCount: number;
  tag: string;
}

export type PushEndpointValidationResult =
  | { ok: true; normalizedUrl: string }
  | { ok: false; reason: string; transientDnsError?: boolean };

export type WebPushSender = (
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  },
  payload: string,
  /** `TTL`: for how many seconds the push service keeps trying to deliver it. */
  options: { TTL: number },
) => Promise<void>;

export interface WebPushServiceDeps {
  config: AppConfig;
  repo: Repository;
  logger: Logger;
  /** Optional custom sender for unit/integration testing without network calls. */
  sender?: WebPushSender;
  /** Disable auto-generating VAPID keys on disk (for tests). */
  disableDiskVapid?: boolean;
}

/** For a message that is only of use now, such as a test. */
const DEFAULT_LIFETIME_SECONDS = 300;

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.home.arpa',
  '.ts.net',
  '.localdomain',
  '.lan',
] as const;

function isPrivateOrDisallowedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }

  const a = nums[0]!;
  const b = nums[1]!;

  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (RFC 2544 network benchmark / private interconnect)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / broadcast
  if (a >= 224) return true;

  return false;
}

function expandIpv6ToHextets(ip: string): number[] | null {
  let normalized = ip.toLowerCase();
  const zoneIdx = normalized.indexOf('%');
  if (zoneIdx !== -1) {
    normalized = normalized.slice(0, zoneIdx);
  }

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = normalized.split('::');
  if (sides.length > 2) return null;

  const leftParts = sides[0] ? sides[0].split(':').filter((p) => p.length > 0) : [];
  const rightParts = sides.length === 2 && sides[1] ? sides[1].split(':').filter((p) => p.length > 0) : [];

  const totalExplicit = leftParts.length + rightParts.length;
  if (sides.length === 1 && totalExplicit !== 8) return null;
  if (sides.length === 2 && totalExplicit > 7) return null;

  const zeroFill = sides.length === 2 ? 8 - totalExplicit : 0;
  const fullParts = [...leftParts, ...Array<string>(zeroFill).fill('0'), ...rightParts];
  if (fullParts.length !== 8) return null;

  const hextets: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isPrivateOrDisallowedIpv6(ip: string): boolean {
  const hextets = expandIpv6ToHextets(ip);
  if (!hextets) return true;

  const h0 = hextets[0]!;
  const h1 = hextets[1]!;
  const h2 = hextets[2]!;
  const h3 = hextets[3]!;
  const h4 = hextets[4]!;
  const h5 = hextets[5]!;
  const h6 = hextets[6]!;
  const h7 = hextets[7]!;

  // :: (unspecified) or ::1 (loopback)
  const firstSevenZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0;
  if (firstSevenZero && (h7 === 0 || h7 === 1)) {
    return true;
  }

  const embeddedFromHextets = (hi: number, lo: number): string =>
    `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 -> validate embedded IPv4
  const isIpv4Mapped =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0);
  if (isIpv4Mapped) {
    return isPrivateOrDisallowedIpv4(embeddedFromHextets(h6, h7));
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765 SIIT), e.g. ::ffff:0:127.0.0.1
  const isIpv4Translated =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0;
  if (isIpv4Translated) {
    return isPrivateOrDisallowedIpv4(embeddedFromHextets(h6, h7));
  }

  // 6to4 2002::/16 embeds the IPv4 address in bits 16-47
  if (h0 === 0x2002) {
    return isPrivateOrDisallowedIpv4(embeddedFromHextets(h1, h2));
  }

  // Teredo 2001:0000::/32: client IPv4 is the last 32 bits XOR 0xffffffff.
  // Reject the whole prefix because Teredo can tunnel to the decoded client.
  if (h0 === 0x2001 && h1 === 0x0000) {
    const decoded = embeddedFromHextets(h6 ^ 0xffff, h7 ^ 0xffff);
    isPrivateOrDisallowedIpv4(decoded);
    return true;
  }

  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)
  ) {
    return true;
  }

  // Unique Local Addresses fc00::/7 (fc00..fdff)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-Local fe80::/10 (fe80..febf)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // Site-Local (deprecated) fec0::/10
  if ((h0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/**
 * SSRF-hardened Web Push endpoint URL validator.
 * Requires `https:`, rejects credentials, `localhost`, `*.local`, `*.internal`,
 * loopback, RFC1918, link-local, ULA, CGNAT, and IPv4-mapped private IP literals.
 */
export function validatePushEndpoint(rawUrl: string): PushEndpointValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || rawUrl.length > 2048) {
    return { ok: false, reason: 'Push endpoint URL is empty or too long.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'Push endpoint URL is malformed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Push endpoint must use https://.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Push endpoint must not include embedded credentials.' };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  if (!host) {
    return { ok: false, reason: 'Push endpoint hostname is empty.' };
  }

  if (host === 'localhost') {
    return { ok: false, reason: 'Push endpoint cannot target localhost.' };
  }

  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return { ok: false, reason: `Push endpoint cannot target private domain (${suffix}).` };
    }
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if (isPrivateOrDisallowedIpv4(host)) {
      return { ok: false, reason: 'Push endpoint cannot target private, loopback, or link-local IPv4 addresses.' };
    }
  } else if (ipVersion === 6) {
    if (isPrivateOrDisallowedIpv6(host)) {
      return { ok: false, reason: 'Push endpoint cannot target private, loopback, link-local, or ULA IPv6 addresses.' };
    }
  } else if (!host.includes('.')) {
    // Reject single-label intranet hostnames (e.g. https://redis/...)
    return { ok: false, reason: 'Push endpoint must use a fully qualified public domain.' };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

function isPrivateOrDisallowedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrDisallowedIpv4(ip);
  if (version === 6) return isPrivateOrDisallowedIpv6(ip);
  return true;
}

/**
 * Full SSRF-hardened Web Push endpoint validator including DNS resolution.
 * Verifies the URL passes `validatePushEndpoint()` AND resolves the hostname via
 * `dns.promises.lookup(host, { all: true })`, ensuring EVERY returned IP address
 * is public and allowed.
 */
export async function validatePushEndpointWithDns(
  rawUrl: string,
  opts?: { allowUnresolvableDns?: boolean },
): Promise<PushEndpointValidationResult> {
  const staticCheck = validatePushEndpoint(rawUrl);
  if (!staticCheck.ok) {
    return staticCheck;
  }

  const parsed = new URL(staticCheck.normalizedUrl);
  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  // IP literals were already verified synchronously by validatePushEndpoint
  if (net.isIP(host) !== 0) {
    return staticCheck;
  }

  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (
      opts?.allowUnresolvableDns &&
      (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME')
    ) {
      return staticCheck;
    }
    return {
      ok: false,
      reason: `Push endpoint DNS resolution failed (${code || 'lookup_error'}).`,
      transientDnsError: true,
    };
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    return {
      ok: false,
      reason: 'Push endpoint DNS resolution returned no IP addresses.',
      transientDnsError: true,
    };
  }

  for (const entry of addresses) {
    if (isPrivateOrDisallowedIp(entry.address)) {
      return {
        ok: false,
        reason: 'Push endpoint resolves to a private, loopback, link-local, or disallowed IP address.',
      };
    }
  }

  return staticCheck;
}

/**
 * Creates an `https.Agent` whose socket-level DNS `lookup` hook validates every resolved
 * IP address immediately before establishing the TCP connection, preventing DNS-rebinding SSRF.
 */
function createSsrfSafeHttpsAgent(): https.Agent {
  const safeLookup: net.LookupFunction = (hostname, options, callback) => {
    const normalizedOpts =
      typeof options === 'number'
        ? { family: options, all: true as const }
        : { ...options, all: true as const };

    dns.lookup(hostname, normalizedOpts, (err, addresses) => {
      if (err) {
        callback(err, '', 4);
        return;
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(
          Object.assign(new Error(`SSRF_DNS_EMPTY: No addresses resolved for ${hostname}`), {
            code: 'ENOTFOUND',
          }),
          '',
          4,
        );
        return;
      }
      for (const entry of addresses) {
        if (isPrivateOrDisallowedIp(entry.address)) {
          callback(
            Object.assign(
              new Error(`SSRF_BLOCKED: Refused connection to disallowed IP for ${hostname}`),
              { code: 'EACCES' },
            ),
            '',
            4,
          );
          return;
        }
      }

      if (typeof options === 'object' && options !== null && options.all) {
        (callback as unknown as (e: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => void)(
          null,
          addresses,
        );
      } else {
        const first = addresses[0]!;
        callback(null, first.address, first.family);
      }
    });
  };

  return new https.Agent({
    keepAlive: false,
    lookup: safeLookup,
  });
}

function loadOrGenerateVapidKeys(vapidPath: string): VapidKeyPair {
  const resolved = path.resolve(vapidPath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(parentDir, 0o700);
  } catch {
    // Best-effort
  }

  if (fs.existsSync(resolved)) {
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = JSON.parse(raw) as Partial<VapidKeyPair>;
    if (
      typeof parsed.publicKey === 'string' &&
      parsed.publicKey.length > 20 &&
      typeof parsed.privateKey === 'string' &&
      parsed.privateKey.length > 20
    ) {
      try {
        fs.chmodSync(resolved, 0o600);
      } catch {
        // Best-effort
      }
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
    }
  }

  const keys = webpush.generateVAPIDKeys();
  const payload: VapidKeyPair = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
  };
  fs.writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Best-effort
  }
  return payload;
}

/**
 * Builds a strictly lock-screen-safe push payload for a run that finished or waits for the user.
 * NEVER includes user prompt text, thread title, or LLM response content.
 */
export function buildRunCompletePushPayload(
  ctx: OnRunCompleteContext,
  unreadCount: number,
  waitingFiles = 0,
): LockScreenSafePushPayload {
  const safeUnread = Math.max(1, Math.floor(unreadCount));
  return {
    title: 'AI-Collab',
    body: describeRunNews(ctx, waitingFiles),
    url: `/t/${encodeURIComponent(ctx.threadId)}`,
    threadId: ctx.threadId,
    badge: safeUnread,
    unreadCount: safeUnread,
    tag: `ai-collab-thread-${ctx.threadId}`,
  };
}

export class WebPushService {
  private readonly repo: Repository;
  private readonly logger: Logger;
  private readonly sender: WebPushSender;
  private readonly usesCustomSender: boolean;
  private readonly ssrfAgent: https.Agent;
  private readonly vapidKeys: VapidKeyPair | null;

  constructor(deps: WebPushServiceDeps) {
    this.repo = deps.repo;
    this.logger = deps.logger;
    this.usesCustomSender = typeof deps.sender === 'function';
    this.ssrfAgent = createSsrfSafeHttpsAgent();

    let keys: VapidKeyPair | null = null;
    if (!deps.disableDiskVapid) {
      try {
        keys = loadOrGenerateVapidKeys(deps.config.paths.vapidPath);
        webpush.setVapidDetails(deps.config.vapidSubject, keys.publicKey, keys.privateKey);
      } catch (err) {
        this.logger.warn('vapid_init_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.vapidKeys = keys;

    this.sender =
      deps.sender ??
      (async (sub, payload, { TTL }) => {
        await webpush.sendNotification(sub, payload, {
          TTL,
          agent: this.ssrfAgent,
        });
      });
  }

  getPublicKey(): string | null {
    return this.vapidKeys?.publicKey ?? null;
  }

  isEnabled(): boolean {
    return this.vapidKeys !== null;
  }

  /**
   * Computes total unread count across active threads for PWA app badge updates.
   */
  private computeTotalUnreadCount(): number {
    try {
      const summaries = this.repo.listThreadSummaries({ includeArchived: false });
      return summaries.reduce((acc, item) => acc + (item.unreadCount > 0 ? 1 : 0), 0);
    } catch {
      return 1;
    }
  }

  /**
   * Sends a strictly lock-screen-safe push notification when an orchestration run finishes.
   */
  async notifyRunComplete(ctx: OnRunCompleteContext, waitingFiles = 0): Promise<{ sent: number; removed: number }> {
    // Whoever runs a workflow or a scheduled task tells once how all of it ended.
    if (ctx.status === 'aborted' || readExtras(this.repo.getRun(ctx.runId))?.partOf) {
      return { sent: 0, removed: 0 };
    }
    const unreadCount = Math.max(1, this.computeTotalUnreadCount());
    const payload = buildRunCompletePushPayload(ctx, unreadCount, waitingFiles);
    return this.sendToAll(payload, newsLifetimeSeconds(ctx));
  }

  /**
   * Tells the devices one sentence about a conversation, or about one that is gone. It must hold no
   * name and no text of the owner. A phone that is off still hears of it for a day.
   */
  async tell(threadId: string | null, body: string): Promise<{ sent: number; removed: number }> {
    const unreadCount = Math.max(1, this.computeTotalUnreadCount());
    const payload: LockScreenSafePushPayload = {
      title: 'AI-Collab',
      body,
      url: threadId ? `/t/${encodeURIComponent(threadId)}` : '/',
      threadId,
      badge: unreadCount,
      unreadCount,
      tag: threadId ? `ai-collab-thread-${threadId}` : 'ai-collab',
    };
    return this.sendToAll(payload, DAY_SECONDS);
  }

  /**
   * Validates a single push subscription endpoint (static + DNS SSRF check) and delivers
   * a serialized lock-screen-safe payload.
   */
  async sendToSubscription(
    sub: PushSubscriptionRecord,
    serializedPayload: string,
    lifetimeSeconds = DEFAULT_LIFETIME_SECONDS,
  ): Promise<'sent' | 'removed' | 'failed'> {
    const check = await validatePushEndpointWithDns(sub.endpoint, {
      allowUnresolvableDns: this.usesCustomSender,
    });
    if (!check.ok) {
      if (check.transientDnsError) {
        this.logger.warn('push_delivery_dns_failed', {
          subscriptionId: sub.id,
          reason: check.reason,
        });
        return 'failed';
      }
      this.logger.warn('push_endpoint_ssrf_blocked_on_send', {
        subscriptionId: sub.id,
        reason: check.reason,
      });
      this.repo.deletePushSubscription(sub.id);
      return 'removed';
    }

    try {
      await this.sender(
        {
          endpoint: check.normalizedUrl,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        serializedPayload,
        { TTL: lifetimeSeconds },
      );
      return 'sent';
    } catch (err) {
      const statusCode =
        typeof err === 'object' && err !== null && 'statusCode' in err
          ? Number((err as { statusCode?: unknown }).statusCode)
          : undefined;

      if (statusCode === 404 || statusCode === 410) {
        this.repo.deletePushSubscription(sub.id);
        this.logger.info('push_subscription_pruned_gone', {
          subscriptionId: sub.id,
          statusCode,
        });
        return 'removed';
      }

      this.logger.warn('push_delivery_failed', {
        subscriptionId: sub.id,
        statusCode: statusCode ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'failed';
    }
  }

  /**
   * Sends a lock-screen-safe payload to all registered push subscriptions.
   * Re-validates every endpoint against the SSRF + DNS validator and prunes 404/410 subscriptions.
   */
  async sendToAll(
    payload: LockScreenSafePushPayload,
    lifetimeSeconds = DEFAULT_LIFETIME_SECONDS,
  ): Promise<{ sent: number; removed: number }> {
    if (!this.vapidKeys && !this.sender) {
      return { sent: 0, removed: 0 };
    }

    const subscriptions: PushSubscriptionRecord[] = this.repo.listPushSubscriptions();
    if (subscriptions.length === 0) {
      return { sent: 0, removed: 0 };
    }

    // Strictly whitelist fields so prompt/response data can never sneak into push payloads
    const safePayload: LockScreenSafePushPayload = {
      title: String(payload.title).slice(0, 80),
      body: String(payload.body).slice(0, 140),
      url: payload.url.startsWith('/') ? payload.url : '/',
      threadId: payload.threadId,
      badge: Math.max(0, Math.floor(payload.badge)),
      unreadCount: Math.max(0, Math.floor(payload.unreadCount)),
      tag: String(payload.tag).slice(0, 80),
    };
    const serialized = JSON.stringify(safePayload);

    let sent = 0;
    let removed = 0;

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        const outcome = await this.sendToSubscription(sub, serialized, lifetimeSeconds);
        if (outcome === 'sent') {
          sent += 1;
        } else if (outcome === 'removed') {
          removed += 1;
        }
      }),
    );

    return { sent, removed };
  }
}
