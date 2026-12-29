import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readPages, type PdfText } from '../src/web/lib/pdf-pages.js';
import { checkBox, japanese, line, lines, makePdf, note, odd, textField, type MadePage } from './pdf-maker.js';

const CMAPS = `${import.meta.dirname}/../node_modules/pdfjs-dist/cmaps/`;

async function read(pages: MadePage[]): Promise<PdfText> {
  const task = pdfjs.getDocument({ data: new Uint8Array(makePdf(pages)), cMapUrl: CMAPS, verbosity: 0 });
  try {
    return await readPages(await task.promise, pdfjs.OPS);
  } finally {
    await task.destroy();
  }
}

/** The text of one page, without the lines that name the document and the page. */
async function readPage(page: MadePage): Promise<string> {
  const { text } = await read([page]);
  const start = '[Text of a PDF with 1 page. Pictures in it are not included.]\n\n[Page 1 of 1]\n';
  expect(text.startsWith(start)).toBe(true);
  return text.slice(start.length);
}

const LEFT = [
  'The tenant pays the rent on the third',
  'working day of each month at the latest.',
  'If the payment is late, the landlord may',
  'ask for a fee of up to five euros. The',
  'deposit is kept in an account of its own.',
];
const RIGHT = [
  'Repairs that cost less than one hundred',
  'euros are paid by the tenant. All other',
  'repairs are paid by the landlord, who has',
  'to start them within fourteen days after',
  'the tenant has told him about the damage.',
];

describe('the text of a page', () => {
  it('has whole paragraphs, and words that were divided at the end of a line', async () => {
    const content =
      line(60, 80, 'Your lease', { size: 18, bold: true }) +
      lines(60, 120, [
        'Dear tenant, the rent for your flat goes up by three per cent next year, because the land-',
        'lord has to pay more for heating, water and the well-known repairs of the roof. The well-',
        'known sum is due in March.',
      ]) +
      lines(60, 190, ['Please answer by the end of the month.']);
    expect(await readPage({ content })).toBe(
      'Your lease\n\n' +
        'Dear tenant, the rent for your flat goes up by three per cent next year, because the landlord has to pay more for heating, water and the well-known repairs of the roof. The well-known sum is due in March.\n\n' +
        'Please answer by the end of the month.',
    );
  });

  it('keeps every amount in the row and column it belongs to', async () => {
    const rows = [
      ['01.03.', 'Opening balance', '', '1,200.00'],
      ['02.03.', 'Rent March', '900.00', '300.00'],
      ['05.03.', 'Salary', '', '2,750.00'],
      ['07.03.', 'Supermarket', '83.15', '2,666.85'],
    ];
    const content =
      line(60, 80, 'Date') + line(130, 80, 'Text') + line(330, 80, 'Paid') + line(440, 80, 'Balance') +
      rows
        .map(([date, text, paid, balance], i) => {
          const y = 100 + 20 * i;
          return line(60, y, date!) + line(130, y, text!) + (paid ? line(352, y, paid, { right: true }) : '') + line(480, y, balance!, { right: true });
        })
        .join('');
    expect(await readPage({ content })).toBe(
      [
        'Date | Text | Paid | Balance',
        '01.03. | Opening balance | | 1,200.00',
        '02.03. | Rent March | 900.00 | 300.00',
        '05.03. | Salary | | 2,750.00',
        '07.03. | Supermarket | 83.15 | 2,666.85',
      ].join('\n'),
    );
  });

  it('reads one column after the other', async () => {
    const content = line(60, 60, 'Rules of the house', { size: 16, bold: true }) + lines(60, 100, LEFT) + lines(320, 100, RIGHT);
    expect(await readPage({ content })).toBe(`Rules of the house\n\n${LEFT.join(' ')}\n\n${RIGHT.join(' ')}`);
  });

  it('has what was filled into a form, and notes', async () => {
    const content = line(60, 100, 'Name:') + line(60, 130, 'I agree') + line(60, 160, 'Send me news');
    const annotations = [
      textField(120, 88, 'name', 'Robin Sample'),
      checkBox(40, 120, 'agree', true),
      checkBox(40, 150, 'news', false),
      note(400, 100, 'Ask about the date'),
    ];
    const text = await readPage({ content, annotations });
    expect(text).toMatch(/^Name:[ |]*Robin Sample$/m);
    expect(text).toMatch(/^\[x\][ |]*I agree$/m);
    expect(text).toMatch(/^\[ \][ |]*Send me news$/m);
    expect(text).toMatch(/^\[Note on this page: Ask about the date\]$/m);
  });

  it('has text that is hard to see, and no text from outside of the page', async () => {
    const content = line(60, 100, 'The rent is 900.') + line(60, 130, 'white words', { white: true }) + line(60, 160, 'tiny words', { size: 1 }) + line(700, 100, 'far away');
    const text = await readPage({ content });
    expect(text).toContain('white words');
    expect(text).toContain('tiny words');
    expect(text).not.toContain('far away');
  });

  it('puts letters that are drawn as one apart', async () => {
    expect(await readPage({ content: odd(60, 100, 'O\ufb03ce \ufb01les') })).toBe('Office files');
  });

  it('is right from right to left, and in Japanese', async () => {
    // Such letters are drawn from left to right too, so the last one comes first.
    expect(await readPage({ content: odd(400, 100, [...'שלום עולם'].reverse().join('')) })).toBe('שלום עולם');
    // The name of the language, in the old encoding
    expect(await readPage({ content: japanese(60, 100, '93fa967b8cea') })).toBe('日本語');
  });

  it('ends somewhere when it is as crowded as a map', async () => {
    const places = Array.from({ length: 12_000 }, (_, i) => line(20 + ((i * 7919) % 5400) / 10, 20 + ((i * 104_729) % 8000) / 10, `${i}`, { size: 5 }));
    const text = await readPage({ content: places.join('') });
    expect(text.length).toBeLessThanOrEqual(50_100);
    expect(text).toMatch(/\n\[The rest of this page is left out\]$/);
  });

  it('is read quickly when somebody made it of words without an end', async () => {
    const word = 'a'.repeat(100_000);
    const small = line(60, 80, `${word} b-`, { size: 0.01 }) + line(60, 80.0125, 'word', { size: 0.01 });
    const text = await readPage({ content: small, annotations: [textField(60, 200, 'name', word)] });
    expect(text).toContain('[The rest of this page is left out]');
  });

  it('cannot look like the mark of another page', async () => {
    const text = await readPage({ content: line(60, 100, '[Page 7 of 9]') });
    expect(text).toBe('(Page 7 of 9)');
  });
});

describe('the pages of a PDF', () => {
  const full = (n: number) => ({ content: lines(60, 60, Array.from({ length: 50 }, (_, i) => `Line ${i + 1} of page ${n} has some words that are only here to fill it.`)) });

  it('are named, also those without text', async () => {
    const { text, kind, withoutText } = await read([
      { content: lines(60, 100, LEFT) },
      { scan: 'flate' },
      { content: lines(60, 100, RIGHT) },
    ]);
    expect(kind).toBe('text');
    expect(withoutText).toEqual([2]);
    expect(text).toBe(
      `[Text of a PDF with 3 pages. Pictures in it are not included.]\n\n[Page 1 of 3]\n${LEFT.join(' ')}\n\n` +
        `[Page 2 of 3]\n[There is no text on this page. It can be a picture or a scan.]\n\n[Page 3 of 3]\n${RIGHT.join(' ')}`,
    );
  });

  it('are read from the beginning and from the end when there are very many', async () => {
    const { text, pages } = await read(Array.from({ length: 300 }, (_, i) => full(i + 1)));
    expect(pages).toBe(300);
    expect(text).toMatch(/\[Page 1 of 300\][^]*\n\n\[Pages 1\d to 29\d are left out here\]\n\n[^]*\[Page 300 of 300\]\nLine 1 of page 300/);
    expect(Buffer.byteLength(text)).toBeLessThan(70_000);
  });

  it('can be a scan, a drawing of letters that nobody can name, or empty', async () => {
    expect((await read([{ scan: 'flate' }, { scan: 'flate' }])).kind).toBe('unreadable');
    expect((await read([{ scan: 'flate', content: line(60, 800, 'Made with a scanner app') }])).kind).toBe('unreadable');
    expect((await read([{ content: odd(60, 100, '☂☃☄★☎☏☐☑☒'.repeat(8)) }])).kind).toBe('unreadable');
    expect((await read([{}])).kind).toBe('empty');
    expect((await read([{ content: line(60, 100, 'Closed today') }])).kind).toBe('text');
  });
});
