import { describe, expect, it } from 'vitest';
import { answerFor, learnedFactor, roomFor, tokensOf } from '../src/server/linked/fit.js';
import { CLOUD, GARAGE, STUDY, linkedAi, type LinkedInput } from './linked-harness.js';

const ai = (input: LinkedInput, settings: LinkedInput['settings'] = {}) =>
  linkedAi({ ...input, settings: { ...input.settings, ...settings } });

describe('about how many tokens a text has', () => {
  it('counts signs of other scripts, digits and signs higher than letters', () => {
    const hundred = (sign: string) => tokensOf(sign.repeat(100));
    expect(['a', 'я', '海', '|', ' '].map(hundred)).toEqual([27, 90, 110, 75, 27]);
    expect(tokensOf('🌊'.repeat(100))).toBe(300);
    expect(tokensOf('12 34 56')).toBe(7);
    expect(tokensOf('')).toBe(0);
  });

  it('counts every sign of a long string without spaces, such as a sum or an address', () => {
    const sum = 'a1b2c3d4e5f6a7b8c9d0e1f2';
    expect(tokensOf(sum)).toBe(24);
    expect(tokensOf(`see ${sum}, then`)).toBeGreaterThan(24);
    // Long words are words.
    expect(tokensOf('Grundstueckseigentuemergemeinschaft')).toBe(10);
    expect(tokensOf('a1b2c3d4')).toBeLessThan(8);
  });

  it('never says less for a text in two parts, and is quick', () => {
    const text = 'Ein Satz, 1234 Zahlen; und 東京.\n'.repeat(20);
    for (const cut of [1, 7, 100, 333]) expect(tokensOf(text.slice(0, cut)) + tokensOf(text.slice(cut))).toBeGreaterThanOrEqual(tokensOf(text));
    const began = performance.now();
    tokensOf(text.repeat(2_000));
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

describe('the room of a linked AI', () => {
  it('leaves a part of the context for the answer, and half where it thinks', () => {
    expect([roomFor(ai(STUDY), 'fast', 24_000), answerFor(ai(STUDY), 'fast')]).toEqual([11_059, 4_096]);
    expect([roomFor(ai(STUDY), 'deep', 24_000), answerFor(ai(STUDY), 'deep')]).toEqual([7_372, 8_192]);
    const small = ai(STUDY, { context: 8_192 });
    expect([roomFor(small, 'deep', 24_000), answerFor(small, 'deep')]).toEqual([5_529, 2_048]);
    expect(roomFor(ai(GARAGE), 'deep', 24_000)).toBe(roomFor(ai(GARAGE), 'fast', 24_000));
  });

  it('has an upper end: of the app for companies, and of patience at home', () => {
    expect([roomFor(ai(CLOUD), 'fast', 24_000), roomFor(ai(CLOUD), 'deep', 30_000)]).toEqual([24_000, 30_000]);
    expect([answerFor(ai(CLOUD, { thinks: 'effort' }), 'fast'), answerFor(ai(CLOUD, { thinks: 'effort' }), 'deep')]).toEqual([8_000, 16_000]);
    const large = ai(STUDY, { context: 262_144 });
    expect([roomFor(large, 'fast', 24_000), answerFor(large, 'fast')]).toEqual([64_000, 32_000]);
    expect(answerFor(ai(CLOUD, { context: 8_192 }), 'fast')).toBe(2_048);
  });

  it('follows what the server counted', () => {
    expect(roomFor(ai(STUDY, { countFactor: 2 }), 'fast', 24_000)).toBe(5_529);
    expect(roomFor(ai(STUDY, { countFactor: 0.5 }), 'fast', 24_000)).toBe(22_118);
  });
});

describe('what one answer teaches about counting', () => {
  const learned = (factor: number, theirs: number, more: { ours?: number; mayCut?: boolean } = {}) =>
    learnedFactor(factor, { ours: 4_000, theirs, mayCut: false, ...more });

  it('goes up at once and down in small steps', () => {
    expect(learned(1, 6_000)).toBe(1.5);
    expect(learned(1, 2_000)).toBe(0.875);
    let factor = 1;
    for (let n = 0; n < 20; n += 1) factor = learned(factor, 2_000) ?? factor;
    expect(factor).toBeCloseTo(0.5, 1);
  });

  it('is nothing where the numbers say nothing', () => {
    expect(learned(1, 4_030)).toBeNull();
    expect(learned(1, 0)).toBeNull();
    expect(learned(1, 900, { ours: 500 })).toBeNull();
    // It may have read only a part. That it counts more is true all the same.
    expect(learned(1, 2_000, { mayCut: true })).toBeNull();
    expect(learned(1, 6_000, { mayCut: true })).toBe(1.5);
  });
});
