import { leftOutMark, pageMark } from '../shared/text-files.js';

/** How the browser marks the pages of a PDF, and the pages that it left out of a long one. */
const PAGE = /^\[Page (\d+) of (\d+)\]$/;
const LEFT_OUT = /^\[Pages? \d+ (?:to \d+ are|is) left out here\]$/;

interface PdfPages {
  /** What stands above the first page. */
  intro: string;
  total: number;
  pages: { number: number; text: string }[];
}

/** Takes the text of a PDF apart by its pages, or returns null when it has none. */
function toPages(text: string): PdfPages | null {
  const intro: string[] = [];
  const pages: { number: number; lines: string[] }[] = [];
  let total = 0;
  for (const line of text.split('\n')) {
    const mark = PAGE.exec(line);
    if (mark) {
      total = Number(mark[2]);
      pages.push({ number: Number(mark[1]), lines: [] });
    } else if (!LEFT_OUT.test(line)) {
      (pages.at(-1)?.lines ?? intro).push(line);
    }
  }
  if (pages.length === 0) return null;
  return {
    intro: intro.join('\n').trim(),
    total,
    pages: pages.map(({ number, lines }) => ({ number, text: lines.join('\n').trim() })),
  };
}

function write({ intro, pages, total }: PdfPages): string {
  const blocks = intro ? [intro] : [];
  let last = 0;
  for (const page of [...pages, { number: total + 1, text: null }]) {
    if (page.number > last + 1) blocks.push(leftOutMark(last + 1, page.number - 1));
    if (page.text !== null) blocks.push(`${pageMark(page.number, total)}\n${page.text}`.trim());
    last = page.number;
  }
  return blocks.join('\n\n');
}

const quote = (numbers: readonly number[]): string =>
  numbers.length > 1 ? `${numbers[0]} to ${numbers.at(-1)}` : `${numbers[0]}`;

/**
 * Keeps whole pages from the beginning and from the end of a PDF. Returns null when the text is not
 * that of a PDF, or when not even its first page fits.
 */
export function shortenPdfText(text: string, maxBytes: number): string | null {
  const pdf = toPages(text);
  if (!pdf) return null;
  const size = (page: { text: string }) => Buffer.byteLength(page.text) + pageMark(pdf.total, pdf.total).length + 3;
  const room = maxBytes - Buffer.byteLength(pdf.intro) - 100;
  const take = (pages: typeof pdf.pages, most: number) => {
    let left = most;
    const fits = pages.findIndex((page) => (left -= size(page)) < 0);
    return fits < 0 ? pages : pages.slice(0, fits);
  };
  const front = take(pdf.pages, 0.75 * room);
  if (front.length === 0) return null;
  const used = front.reduce((sum, page) => sum + size(page), 0);
  const back = take(pdf.pages.slice(front.length).reverse(), room - used).reverse();
  return write({ ...pdf, pages: [...front, ...back] });
}

/** Names the pages that are in the text of a long PDF, or null when all of them are. */
export function pagesLeft(text: string): string | null {
  const pdf = toPages(text);
  if (!pdf || pdf.pages.length === pdf.total) return null;
  const numbers = pdf.pages.map((page) => page.number);
  const gap = numbers.findIndex((number, i) => i > 0 && number > numbers[i - 1]! + 1);
  const [front, back] = gap < 0 ? [numbers, []] : [numbers.slice(0, gap), numbers.slice(gap)];
  const pages = back.length > 0 ? `${quote(front)} and ${quote(back)}` : quote(front);
  return `${numbers.length > 1 ? 'pages' : 'page'} ${pages} of ${pdf.total}`;
}
