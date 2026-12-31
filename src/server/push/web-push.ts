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
import { checkedLookup, isPrivateAddress, PRIVATE_NAME_ENDINGS } from '../security/private-address.js';
import { DAY_SECONDS, describeRunNews, newsLifetimeSeconds, type RunFiles } from './run-news.js';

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

  for (const suffix of PRIVATE_NAME_ENDINGS) {
    if (host.endsWith(suffix)) {
      return { ok: false, reason: `Push endpoint cannot target private domain (${suffix}).` };
    }
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if (isPrivateAddress(host)) {
      return { ok: false, reason: 'Push endpoint cannot target private, loopback, or link-local IPv4 addresses.' };
    }
  } else if (ipVersion === 6) {
    if (isPrivateAddress(host)) {
      return { ok: false, reason: 'Push endpoint cannot target private, loopback, link-local, or ULA IPv6 addresses.' };
    }
  } else if (!host.includes('.')) {
    // Reject single-label intranet hostnames (e.g. https://redis/...)
    return { ok: false, reason: 'Push endpoint must use a fully qualified public domain.' };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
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
    if (isPrivateAddress(entry.address)) {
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
  return new https.Agent({
    keepAlive: false,
    lookup: checkedLookup(isPrivateAddress),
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
  files?: RunFiles,
): LockScreenSafePushPayload {
  const safeUnread = Math.max(1, Math.floor(unreadCount));
  return {
    title: 'AI-Collab',
    body: describeRunNews(ctx, files),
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
  async notifyRunComplete(ctx: OnRunCompleteContext, files?: RunFiles): Promise<{ sent: number; removed: number }> {
    // Whoever runs a workflow or a scheduled task tells once how all of it ended.
    if (ctx.status === 'aborted' || readExtras(this.repo.getRun(ctx.runId))?.partOf) {
      return { sent: 0, removed: 0 };
    }
    const unreadCount = Math.max(1, this.computeTotalUnreadCount());
    const payload = buildRunCompletePushPayload(ctx, unreadCount, files);
    return this.sendToAll(payload, newsLifetimeSeconds(ctx));
  }

  /**
   * Tells the devices one sentence about a conversation, or about one that is gone. It must hold no
   * name and no text of the owner. A phone that is off still hears of it within this time.
   */
  async tell(threadId: string | null, body: string, lifetimeSeconds = DAY_SECONDS): Promise<{ sent: number; removed: number }> {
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
    return this.sendToAll(payload, lifetimeSeconds);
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
