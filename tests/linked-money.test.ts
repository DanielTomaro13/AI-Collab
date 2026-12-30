import { describe, expect, it } from 'vitest';
import { Meter, priceFor } from '../src/server/linked/money.js';
import { TurnBill } from '../src/server/orchestrator/spend.js';
import { CLOUD, STUDY, linkedAi, type LinkedInput } from './linked-harness.js';

const MILLION = 1_000_000;
const ai = (more: Partial<LinkedInput> = {}, settings: LinkedInput['settings'] = {}) =>
  linkedAi({ ...CLOUD, ...more, settings: { ...CLOUD.settings, ...settings } });
/** About a million tokens. */
const LONG = '海'.repeat(909_091);

describe('the price of an answer', () => {
  it('is that of the model, nothing at home, and high where nobody knows it', () => {
    expect(priceFor(ai(), 'fast')).toEqual({ in: 0.5, out: 1.5, isAssumed: false });
    expect(priceFor(ai(), 'deep')).toEqual({ in: 2, out: 8, isAssumed: false });
    expect(priceFor(ai({}, { price: null }), 'fast')).toEqual({ in: 15, out: 75, isAssumed: true });
    expect(priceFor(linkedAi({ ...STUDY, settings: { ...STUDY.settings, price: CLOUD.settings!.price } }), 'deep')).toBeNull();
  });
});

describe('the meter', () => {
  it('counts nothing before a server took the question, and then every word at once', () => {
    const meter = new Meter(ai(), 'fast');
    expect(meter.usage()).toEqual({ costUsd: 0 });
    meter.begin(MILLION);
    expect(meter.costUsd).toBeCloseTo(0.5);
    meter.wrote(LONG);
    expect(meter.costUsd).toBeCloseTo(2);
    meter.counted({ input: 800_000, output: 600_000, thinking: 100_000, cached: 5 });
    expect(meter.usage()).toEqual({
      inputTokens: 800_000,
      outputTokens: 600_000,
      thinkingTokens: 100_000,
      cachedTokens: 5,
      costUsd: (800_000 * 0.5 + 700_000 * 1.5) / MILLION,
    });
  });

  it('counts an answer in small pieces like the whole of it', () => {
    const [whole, pieces] = [new Meter(ai(), 'fast'), new Meter(ai(), 'fast')];
    for (const meter of [whole, pieces]) meter.begin(0);
    const text = 'The sea is calm today. '.repeat(100);
    whole.wrote(text);
    for (const sign of text) pieces.wrote(sign);
    expect(pieces.costUsd).toBeCloseTo(whole.costUsd);
  });

  it('adds up what was asked twice', () => {
    const meter = new Meter(ai(), 'deep');
    meter.begin(MILLION);
    meter.begin(MILLION);
    meter.counted({ input: 500_000, output: 0 });
    expect(meter.costUsd).toBeCloseTo(3);
  });

  it('believes known services, and of an unknown one never less than half of its own count', () => {
    const little = (one: ReturnType<typeof ai>) => {
      const meter = new Meter(one, 'fast');
      meter.begin(MILLION);
      meter.wrote(LONG);
      meter.counted({ input: 0, output: 0 });
      return meter.costUsd;
    };
    expect(little(ai())).toBeCloseTo(1);
    expect(little(ai({ choice: 'deepseek', address: 'https://api.deepseek.com' }))).toBe(0);
    expect(little(ai({ address: 'https://api.mistral.ai/v1' }))).toBe(0);
    // A program at home that passes questions on is no known service.
    expect(little(ai({ choice: 'lm-studio', address: 'http://127.0.0.1:1234/v1' }))).toBeCloseTo(1);
    const more = new Meter(ai(), 'fast');
    more.begin(1);
    more.counted({ input: MILLION });
    expect(more.costUsd).toBeCloseTo(0.5);
  });

  it('takes the cost that a service names only from the one that is known for it', () => {
    for (const [choice, cost] of [['openrouter', 0.25], ['other', 0.5]] as const) {
      const meter = new Meter(ai({ choice }), 'fast');
      meter.begin(MILLION);
      meter.counted({ input: MILLION, output: 0, costUsd: 0.25 });
      expect(meter.costUsd, choice).toBeCloseTo(cost);
    }
  });

  it('knows no limit without one, and at 0 stops at once what costs money', () => {
    const spent = (limit: number | undefined, one = ai()) => new Meter(one, 'fast', limit).isSpent(MILLION);
    expect([spent(undefined), spent(0), spent(0.4), spent(0.6)]).toEqual([false, true, true, false]);
    expect(new Meter(ai(), 'fast', 0).isSpent()).toBe(true);
    expect(spent(0, linkedAi(STUDY))).toBe(false);
    const free = { in: 0, out: 0 };
    expect(spent(0, ai({}, { price: { fast: free, deep: free, from: 'owner', at: 0 } }))).toBe(false);
    // 60,000 tokens at the highest price that the app knows.
    expect(new Meter(ai({}, { price: null }), 'fast', 1).isSpent(70_000)).toBe(true);
  });

  it('reaches the limit in the middle of an answer', () => {
    const meter = new Meter(ai(), 'fast', 1);
    meter.begin(MILLION);
    expect(meter.isSpent()).toBe(false);
    meter.wrote(LONG.slice(0, 300_000));
    expect(meter.isSpent()).toBe(false);
    meter.wrote(LONG.slice(0, 100_000));
    expect(meter.isSpent()).toBe(true);
  });

  it('says how much a computer at home read and wrote, but no sum', () => {
    const meter = new Meter(linkedAi(STUDY), 'fast', 0);
    meter.begin(100);
    meter.wrote('Yes.');
    expect(meter.usage()).toEqual({});
    meter.counted({ input: 90, output: 2 });
    expect(meter.usage()).toEqual({ inputTokens: 90, outputTokens: 2 });
  });
});

describe('the bill of a turn', () => {
  it('has the newest number of a linked AI, and thinking in it only once', () => {
    const bill = new TurnBill(CLOUD.id!);
    bill.add({ type: 'init', provider: CLOUD.id!, transport: 'linked', model: 'cloud-fast' });
    const meter = new Meter(ai(), 'fast');
    meter.begin(MILLION);
    bill.add({ type: 'usage', usage: meter.usage() });
    expect(bill.paidUsd).toBeCloseTo(0.5);
    meter.counted({ input: MILLION, output: 100_000, thinking: 900_000 });
    bill.add({ type: 'done', fullText: 'Yes.', thinking: '', durationMs: 1, usage: meter.usage() });
    expect(bill.paidUsd).toBeCloseTo(2);
  });

  it('is 0 for a computer at home', () => {
    const bill = new TurnBill(STUDY.id!);
    bill.add({ type: 'init', provider: STUDY.id!, transport: 'linked', model: 'small:8b' });
    const meter = new Meter(linkedAi(STUDY), 'fast');
    meter.begin(100);
    meter.counted({ input: 90, output: 2 });
    bill.add({ type: 'usage', usage: meter.usage() });
    expect(bill.paidUsd).toBe(0);
  });
});
