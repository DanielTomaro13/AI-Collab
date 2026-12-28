import { describe, expect, it } from 'vitest';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { checkPdf, isPdf, pageList, pagesWithoutText, sentAsPictures } from '../src/web/lib/pdf-files.js';
import { whoCanLook } from '../src/web/lib/pictures.js';

const file = (name: string, content: string, type = '') => new File([content], name, { type });

describe('a PDF that was picked', () => {
  it('is known by its name or by its kind', () => {
    expect(isPdf(file('Bill.PDF', ''))).toBe(true);
    expect(isPdf(file('bill', '', 'application/pdf'))).toBe(true);
    expect(isPdf(file('bill.pdf.txt', '', 'text/plain'))).toBe(false);
  });

  it('is only opened when it can be one', async () => {
    await expect(checkPdf(file('a.pdf', 'some words first %PDF-1.4'))).resolves.toBeUndefined();
    await expect(checkPdf(file('a.pdf', '<html>'))).rejects.toThrow('"a.pdf" is not really a PDF');
    await expect(checkPdf(file('a.pdf', ''))).rejects.toThrow('"a.pdf" is empty.');
  });
});

describe('words about pages', () => {
  it('name each page once', () => {
    expect(pageList([4])).toBe('4');
    expect(pageList([4, 5])).toBe('4 and 5');
    expect(pageList([1, 2, 3, 7, 9, 10])).toBe('1 to 3, 7, 9 and 10');
  });

  it('tell the owner what the agents cannot read', () => {
    expect(pagesWithoutText('a.pdf', [])).toBeNull();
    expect(pagesWithoutText('a.pdf', [2])).toMatch(/^Page 2 of "a\.pdf" has no text/);
    expect(pagesWithoutText('a.pdf', [2, 3])).toMatch(/^Pages 2 and 3 of "a\.pdf" have no text/);
  });

  it('tell the agents which pages they see as pictures', () => {
    expect(sentAsPictures(1, 1)).toBe('[This PDF has 1 page and no text that can be read. It was added as a picture.]');
    expect(sentAsPictures(2, 2)).toBe('[This PDF has 2 pages and no text that can be read. They were added as pictures.]');
    expect(sentAsPictures(1, 5)).toBe('[This PDF has 5 pages and no text that can be read. Only page 1 was added, as a picture.]');
    expect(sentAsPictures(3, 12)).toBe('[This PDF has 12 pages and no text that can be read. Only pages 1 to 3 were added, as pictures.]');
  });
});

it('finds who can look at the pages of a scan', () => {
  const health = (provider: ProviderId, supportsImages: boolean, more = {}) =>
    ({ provider, enabled: true, ready: true, hasApiFallback: false, capabilities: { supportsImages }, ...more }) as ProviderHealth;
  const providers = [health('claude', false), health('grok', false, { hasApiFallback: true }), health('antigravity', true)];
  expect(whoCanLook(['claude', 'grok'], providers)).toEqual({ chosen: ['grok'], others: ['antigravity'] });
  expect(whoCanLook(['claude'], [health('claude', false), health('antigravity', true, { ready: false })])).toEqual({ chosen: [], others: [] });
});
