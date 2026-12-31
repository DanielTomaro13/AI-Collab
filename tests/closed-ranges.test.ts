import { describe, expect, it } from 'vitest';
import { CLOSED_IPV4, isPrivateAddress } from '../src/server/security/private-address.js';

const numberOf = (address: string): number => address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
const addressOf = (number: number): string => [24, 16, 8, 0].map((bits) => Math.floor(number / 2 ** bits) % 256).join('.');
const edgesOf = (range: string): { first: number; last: number } => {
  const [address = '', bits] = range.split('/');
  return { first: numberOf(address), last: numberOf(address) + 2 ** (32 - Number(bits)) - 1 };
};

describe('the ranges that are not the internet', () => {
  it('hold what is private, reserved or somewhere in between', () => {
    expect([...CLOSED_IPV4].sort()).toEqual([
      '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16',
      '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
    ]);
  });

  it.each([...CLOSED_IPV4])('are closed from the first to the last address of %s', (range) => {
    const { first, last } = edgesOf(range);
    expect([first, first + 1, last - 1, last].map(addressOf).filter((address) => !isPrivateAddress(address))).toEqual([]);
    // Written as a new address, the same one stays the same.
    expect(isPrivateAddress(`::ffff:${addressOf(first + 1)}`)).toBe(true);
  });

  it('end where they end', () => {
    const inside = (number: number): boolean => CLOSED_IPV4.map(edgesOf).some(({ first, last }) => number >= first && number <= last);
    const beside = CLOSED_IPV4.map(edgesOf).flatMap(({ first, last }) => [first - 1, last + 1]).filter((n) => n >= 0 && n < 2 ** 32 && !inside(n));
    expect(beside.length).toBeGreaterThan(10);
    expect(beside.map(addressOf).filter(isPrivateAddress)).toEqual([]);
    expect(['1.1.1.1', '8.8.8.8', '172.32.0.1', '192.0.1.1', '100.128.0.1'].filter(isPrivateAddress)).toEqual([]);
  });

  it('close whatever cannot be read as an address', () => {
    for (const odd of ['', '10', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', ' 1.1.1.1', 'example.org']) expect(isPrivateAddress(odd), odd).toBe(true);
  });
});
