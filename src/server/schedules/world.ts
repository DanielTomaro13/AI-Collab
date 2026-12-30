import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

/** What the scheduler asks the Mac itself, so that a test can answer in its place. */
export interface World {
  /** No connection to the internet for certain. */
  isOffline(): boolean;
  canFind(host: string): Promise<boolean>;
  /** When the Mac was started. */
  bootedAt(now: number): number;
  /** Another one after each update of the app. */
  build: string;
}

const LOOK_UP_MS = 5_000;

/** Addresses that exist without any connection: the Mac itself, Tailscale, and those a Mac gives itself. */
const ownNet = new net.BlockList();
ownNet.addSubnet('127.0.0.0', 8, 'ipv4');
ownNet.addSubnet('100.64.0.0', 10, 'ipv4');
ownNet.addSubnet('169.254.0.0', 16, 'ipv4');
ownNet.addAddress('::1', 'ipv6');
ownNet.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
ownNet.addSubnet('fe80::', 10, 'ipv6');

export function hasOutsideAddress(interfaces: ReturnType<typeof os.networkInterfaces>): boolean {
  return Object.values(interfaces).some((addresses) =>
    addresses?.some(({ address, family, internal }) => !internal && !ownNet.check(address, family === 'IPv6' ? 'ipv6' : 'ipv4')),
  );
}

async function canFind(host: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), LOOK_UP_MS);
  });
  try {
    return await Promise.race([dns.lookup(host).then(() => true), tooLong]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Every build writes this file anew. */
function buildOfThisApp(): string {
  try {
    return String(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
  } catch {
    return '';
  }
}

export const thisMac = (): World => ({
  isOffline: () => !hasOutsideAddress(os.networkInterfaces()),
  canFind,
  bootedAt: (now) => now - os.uptime() * 1000,
  build: buildOfThisApp(),
});
