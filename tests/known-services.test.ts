import { describe, expect, it } from 'vitest';

import { checkAddress } from '../src/server/connections/safe-fetch.js';
import { isSameSite } from '../src/server/connections/sign-in.js';
import { KNOWN_SERVICES, NOT_POSSIBLE } from '../src/shared/known-services.js';

const unique = (values: string[]): boolean => new Set(values).size === values.length;

describe('the known services', () => {
  it('have names of their own', () => {
    for (const field of ['key', 'name', 'slug', 'url'] as const) expect(unique(KNOWN_SERVICES.map((s) => s[field]))).toBe(true);
  });

  it.each(KNOWN_SERVICES.map((s) => [s.name, s] as const))('%s is complete', (_name, service) => {
    expect(service.slug).toMatch(/^[a-z][a-z0-9]{1,13}$/);
    expect(service.slug).not.toBe('app');
    expect(checkAddress(service.url).protocol).toBe('https:');
    expect(service.about).toMatch(/^[A-Z].*\.$/);
    expect(service.hosts.length).toBeGreaterThan(0);
    for (const host of service.hosts) expect(new URL(`https://${host}`).hostname).toBe(host);
  });

  it.each(KNOWN_SERVICES.filter((s) => s.how === 'key').map((s) => [s.name, s] as const))('%s says where to get the key', (_name, service) => {
    const { link, steps, header } = service.keyHelp!;
    const { hostname } = checkAddress(link);
    expect(service.hosts.some((host) => isSameSite(host, hostname))).toBe(true);
    expect(steps.length).toBeGreaterThan(1);
    expect(header).toMatch(/^[A-Za-z][A-Za-z-]*$/);
  });

  it('gives key steps only where a key is needed', () => {
    expect(KNOWN_SERVICES.filter((s) => s.keyHelp && s.how !== 'key')).toEqual([]);
  });

  it('no host belongs to two of them', () => {
    expect(unique(KNOWN_SERVICES.flatMap((s) => s.hosts))).toBe(true);
  });

  it('names those that cannot be connected, with the reason', () => {
    expect(NOT_POSSIBLE.length).toBeGreaterThan(0);
    for (const { name, why } of NOT_POSSIBLE) {
      expect(why).toMatch(/\.$/);
      expect(KNOWN_SERVICES.some((s) => name.includes(s.name))).toBe(false);
    }
  });
});
