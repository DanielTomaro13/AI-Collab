import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import { describeFailure, formatRelativeTime } from '../src/web/lib/format.js';
import { plainDetail } from '../src/web/lib/readable.js';

describe('error details in plain words', () => {
  it('leaves a sentence as it is', () => {
    expect(plainDetail('The program stopped (code 1).')).toBe('The program stopped (code 1).');
    expect(plainDetail('Use {name} in the text [1].')).toBe('Use {name} in the text [1].');
  });

  it('keeps the sentence inside an error object and drops the rest', () => {
    expect(plainDetail('429 {"type":"error","error":{"type":"limit","message":"Your plan is \\"full\\"."}}')).toBe(
      '429: Your plan is "full".',
    );
    expect(plainDetail('{"error":{"message":"Try later."}}')).toBe('Try later.');
    expect(plainDetail('{\n  "error": {\n    "message": "Try later."\n  }\n}')).toBe('Try later.');
  });

  it('shows nothing when only data is left', () => {
    expect(plainDetail('{"code":7}')).toBeNull();
    expect(plainDetail('[{"code":7}]')).toBeNull();
    expect(plainDetail('{"message":"{\\"code\\":7}"}')).toBeNull();
    expect(plainDetail('')).toBeNull();
    expect(plainDetail(null)).toBeNull();
  });
});

describe('failure headlines', () => {
  it('never shows a code', () => {
    for (const code of [...Object.values(ERROR_CODES), 'SOMETHING_NEW', null]) {
      expect(describeFailure(code, 'Claude')).toMatch(/^[A-Z][^_{]+\.$/);
    }
    expect(describeFailure('CLI_SUBSCRIPTION_CAP', 'Claude')).toBe('Claude has reached its usage limit.');
  });
});

describe('time since', () => {
  it('does not count zero minutes', () => {
    expect(formatRelativeTime(Date.now() - 50_000)).toBe('now');
    expect(formatRelativeTime(Date.now() - 61_000)).toBe('1m');
  });
});
