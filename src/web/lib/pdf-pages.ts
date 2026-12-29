import type { PageViewport, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { leftOutMark, MAX_FILE_TEXT_BYTES, pageMark } from '../../shared/text-files.js';
import { layoutText, type Piece } from './pdf-layout.js';

/** The part of the room for the first pages, as on the Mac when it shortens a long text. */
const FRONT_SHARE = 0.75;
/** No page that a person reads has more. */
const MAX_PAGE_CHARS = 50_000;
/** Pieces of text on one page. A crowded table has a thousand, a map can have many more. */
const MAX_PAGE_ITEMS = 6000;
/** Fewer letters on a page than this can be the stamp of a scanner app. */
const FEW_LETTERS = 50;
/** Below this share of letters and digits, the PDF does not say which letters its signs stand for. */
const MIN_LETTER_SHARE = 0.4;

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/g;
/** Letters as they are drawn, such as an f and an i in one. */
const DRAWN_LETTERS = /[\ufb00-\ufb4f\ufb50-\ufdff\ufe70-\ufefc]+/g;

type Matrix = readonly number[];
interface TextItem {
  str: string;
  dir: string;
  transform: Matrix;
  width: number;
  height: number;
  fontName: string;
}
interface TextStyle {
  vertical?: boolean;
}

const letters = (text: string): number => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
const bytes = (text: string): number => new TextEncoder().encode(text).length;

/** Bullets, boxes and ticks of the fonts that Windows has for them */
const SYMBOLS: Record<string, string> = {
  '\uf0b7': '•', '\uf0a7': '•', '\uf0d8': '•', '\uf076': '•',
  '\uf06f': '☐', '\uf0a8': '☐', '\uf071': '☐', '\uf0fe': '☑', '\uf0fd': '☒', '\uf0fc': '✓', '\uf0fb': '✗',
};

function cleanText(text: string): string {
  return text
    .replace(DRAWN_LETTERS, (drawn) => drawn.normalize('NFKC'))
    // Two letters that are drawn as one come out of many PDFs in the wrong order.
    .replace(/\u0627([\u0622\u0623\u0625])\u0644/g, '\u0627\u0644$1')
    .replace(/\p{Co}/gu, (sign) => SYMBOLS[sign] ?? '')
    .replace(/[\p{Cc}\ufffe\uffff]/gu, ' ')
    .replace(/(?:\.\s?){6,}/g, ' ... ')
    .replace(/_{6,}/g, '____');
}

function multiply(a: Matrix, b: Matrix): number[] {
  const [a0 = 1, a1 = 0, a2 = 0, a3 = 1, a4 = 0, a5 = 0] = a;
  const [b0 = 1, b1 = 0, b2 = 0, b3 = 1, b4 = 0, b5 = 0] = b;
  return [
    a0 * b0 + a2 * b1, a1 * b0 + a3 * b1,
    a0 * b2 + a2 * b3, a1 * b2 + a3 * b3,
    a0 * b4 + a2 * b5 + a4, a1 * b4 + a3 * b5 + a5,
  ];
}

/** Text in one direction of writing. A page can have more than one, for example in its margin. */
interface Direction {
  pieces: Piece[];
  letters: number;
}

/**
 * Places the text of a page as a reader sees it, turned so that each direction of writing runs from
 * left to right. Text outside of the page is left out, because nobody sees it.
 */
function toDirections(items: readonly TextItem[], styles: Record<string, TextStyle>, viewport: PageViewport): Direction[] {
  const directions = new Map<string, Direction>();
  const seen = new Set<string>();
  let space = false;
  let count = 0;
  for (const item of items) {
    if (!item.str.trim()) {
      space ||= item.str !== '';
      continue;
    }
    const [a = 1, b = 0, c = 0, d = 1, px = 0, py = 0] = multiply(viewport.transform, item.transform);
    const own = Math.hypot(item.transform[0]!, item.transform[1]!) || 1;
    const scale = Math.hypot(a, b) / own;
    const vertical = styles[item.fontName]?.vertical === true;
    const [width, height] = vertical ? [item.height * scale, item.width * scale] : [item.width * scale, item.height * scale];
    const angle = vertical ? Math.PI / 2 : Math.atan2(b, a);
    const x = px * Math.cos(angle) + py * Math.sin(angle);
    const y = py * Math.cos(angle) - px * Math.sin(angle);
    const farX = px + Math.cos(angle) * width;
    const farY = py + Math.sin(angle) * width;
    const isOutside =
      Math.max(px, farX) < 0 || Math.min(px, farX) > viewport.width || Math.max(py, farY) < 0 || Math.min(py, farY) > viewport.height + height;
    const piece: Piece = {
      text: cleanText(item.str),
      x, y, width,
      size: height || Math.hypot(c, d) || 1,
      rtl: item.dir === 'rtl',
      order: count,
      spaceBefore: space || /^\s/.test(item.str),
    };
    count += 1;
    space = /\s$/.test(item.str);
    // Bold letters are sometimes made by writing the same text twice.
    const key = `${item.str}@${Math.round((2 * x) / piece.size)}:${Math.round((2 * y) / piece.size)}`;
    if (isOutside || seen.has(key)) continue;
    seen.add(key);
    const degrees = String(Math.round((angle * 36) / Math.PI));
    const direction = directions.get(degrees) ?? { pieces: [], letters: 0 };
    direction.pieces.push(piece);
    direction.letters += letters(item.str);
    directions.set(degrees, direction);
  }
  return [...directions.values()].sort((p, q) => q.letters - p.letters);
}

/** Text from right to left is laid out as in a mirror. Then every page starts at the same side. */
function mirror(pieces: readonly Piece[]): Piece[] {
  return pieces.map((piece) => ({ ...piece, x: -piece.x - piece.width }));
}

interface Annotation {
  subtype?: string;
  rect: number[];
  fieldType?: string;
  fieldValue?: unknown;
  checkBox?: boolean;
  radioButton?: boolean;
  exportValue?: string;
  buttonValue?: string;
  options?: { exportValue: string; displayValue: string }[];
  password?: boolean;
  textContent?: string[];
  contentsObj?: { str?: string };
}

/** What somebody filled in or typed onto the page. It is kept apart from the text of the page. */
function filledIn(annotation: Annotation): string[] {
  const { fieldType, fieldValue, options = [] } = annotation;
  if (annotation.subtype === 'FreeText') {
    return annotation.contentsObj?.str?.split(/\r\n?|\n/) ?? annotation.textContent ?? [];
  }
  if (annotation.subtype !== 'Widget' || annotation.password) return [];
  if (annotation.checkBox) return [fieldValue && fieldValue === annotation.exportValue ? '[x]' : '[ ]'];
  if (annotation.radioButton) return [fieldValue && fieldValue === annotation.buttonValue ? '(x)' : '( )'];
  if (fieldType !== 'Tx' && fieldType !== 'Ch') return [];
  const values = (Array.isArray(fieldValue) ? fieldValue : [fieldValue]).filter((v): v is string => typeof v === 'string');
  return values
    .map((value) => options.find((option) => option.exportValue === value)?.displayValue ?? value)
    .flatMap((value) => value.split(/\r\n?|\n/));
}

function toItems(annotation: Annotation): TextItem[] {
  const lines = filledIn(annotation).filter((line) => line.trim());
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = annotation.rect;
  const [left, bottom] = [Math.min(x0, x1), Math.min(y0, y1)];
  const lineHeight = Math.abs(y1 - y0) / Math.max(1, lines.length);
  const size = Math.min(11, Math.max(4, lineHeight * 0.75));
  return lines.map((str, i) => ({
    str: ` ${str} `,
    dir: str.search(RTL) >= 0 ? 'rtl' : 'ltr',
    transform: [size, 0, 0, size, left + 1, bottom + (lines.length - i - 1) * lineHeight + (lineHeight - size) / 2 + 0.2 * size],
    width: Math.min(Math.abs(x1 - x0), str.length * size * 0.5),
    height: size,
    fontName: '',
  }));
}

/** Comments that a reader left on the page, for example next to a marked sentence. */
function notesOf(annotations: readonly Annotation[]): string[] {
  const without = ['Popup', 'Link', 'Widget', 'FreeText'];
  return annotations
    .filter((annotation) => !without.includes(annotation.subtype ?? ''))
    .map((annotation) => cleanText(annotation.contentsObj?.str ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((note) => `[Note on this page: ${note}]`);
}

/** Safari cannot go through the parts of a stream with a loop, so they are taken one by one. */
async function textItems(
  page: PDFPageProxy,
): Promise<{ items: TextItem[]; styles: Record<string, TextStyle>; isWhole: boolean }> {
  const reader = page.streamTextContent().getReader() as ReadableStreamDefaultReader<{
    items: TextItem[];
    styles: Record<string, TextStyle>;
  }>;
  const items: TextItem[] = [];
  const styles: Record<string, TextStyle> = {};
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { items, styles, isWhole: true };
    items.push(...value.items);
    Object.assign(styles, value.styles);
    if (items.length > MAX_PAGE_ITEMS) {
      await reader.cancel(new Error('enough'));
      return { items: items.slice(0, MAX_PAGE_ITEMS), styles, isWhole: false };
    }
  }
}

/** Whether the PDF does not say for many of its signs which letters they are. */
function isGarbled(text: string): boolean {
  const signs = text.replace(/[\s|.…_\-–—]/g, '').length;
  return signs >= FEW_LETTERS && letters(text) < MIN_LETTER_SHARE * signs;
}

interface PageText {
  text: string;
  garbled: boolean;
}

async function readPage(doc: PDFDocumentProxy, pageNumber: number, words: Set<string>): Promise<PageText> {
  const page = await doc.getPage(pageNumber);
  try {
    const { items, styles, isWhole } = await textItems(page);
    const annotations = (await page.getAnnotations().catch(() => [])) as Annotation[];
    const all = [...items, ...annotations.flatMap(toItems)];
    const text = all.map((item) => item.str).join(' ');
    // Matches every word, because a search for only those with a hyphen can take minutes.
    for (const [word] of text.matchAll(/\p{L}+(?:-\p{L}+)*/gu)) if (word.includes('-')) words.add(word);
    const isRtl = 2 * (text.match(RTL)?.length ?? 0) > letters(text);
    const parts = toDirections(all, styles, page.getViewport({ scale: 1 })).map(({ pieces }) =>
      layoutText(isRtl ? mirror(pieces) : pieces, isRtl, (word) => words.has(word)),
    );
    const whole = [...parts, ...notesOf(annotations)]
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      // Only the marks between the pages look like this.
      .replace(/^\[(Pages? \d+ [^\]\n]*)\]/gm, '($1)')
      .trim();
    return {
      text: isWhole && whole.length <= MAX_PAGE_CHARS ? whole : `${whole.slice(0, MAX_PAGE_CHARS)}\n[The rest of this page is left out]`,
      garbled: isGarbled(text),
    };
  } finally {
    page.cleanup();
  }
}

/** What the PDF library calls the ways to paint something. */
type PaintNames = Readonly<Record<string, number>>;

/** What can be seen on the first pages: pictures, as in a scan, only lines and shapes, or nothing. */
async function seenOnPages(doc: PDFDocumentProxy, names: PaintNames): Promise<'pictures' | 'drawings' | 'nothing'> {
  const numbers = (pattern: RegExp) => new Set(Object.keys(names).filter((name) => pattern.test(name)).map((name) => names[name]));
  const pictures = numbers(/^paint.*Image/);
  const drawings = numbers(/^(?:constructPath|shadingFill|showText|showSpacedText)$/);
  let seen: 'drawings' | 'nothing' = 'nothing';
  for (let n = 1; n <= Math.min(3, doc.numPages); n += 1) {
    const { fnArray } = await (await doc.getPage(n)).getOperatorList();
    if (fnArray.some((op) => pictures.has(op))) return 'pictures';
    if (fnArray.some((op) => drawings.has(op))) seen = 'drawings';
  }
  return seen;
}

export interface PdfText {
  text: string;
  pages: number;
  /** Pages without text that can be read, among those that were looked at. */
  withoutText: number[];
  /** `unreadable` is a scan or a drawing: it can only be looked at. */
  kind: 'text' | 'unreadable' | 'empty';
}

/**
 * Reads the text of a PDF. Of a very long one it reads as much from the beginning and from the end
 * as the agents can get at most.
 */
export async function readPages(
  doc: PDFDocumentProxy,
  names: PaintNames,
  onPage: (count: number) => void = () => undefined,
): Promise<PdfText> {
  const pages = doc.numPages;
  const texts = new Map<number, PageText>();
  const words = new Set<string>();
  const read = async (n: number): Promise<number> => {
    const page = await readPage(doc, n, words);
    texts.set(n, page);
    onPage(texts.size);
    return bytes(page.text);
  };
  let front = 1;
  for (let size = 0; front <= pages && size <= FRONT_SHARE * MAX_FILE_TEXT_BYTES; front += 1) size += await read(front);
  let back = pages;
  for (let size = 0; back >= front && size <= (1 - FRONT_SHARE) * MAX_FILE_TEXT_BYTES; back -= 1) size += await read(back);

  const withoutText = [...texts].filter(([, page]) => !page.text || page.garbled).map(([n]) => n).sort((a, b) => a - b);
  const found = [...texts.values()].reduce((sum, page) => sum + letters(page.text), 0);
  let kind: PdfText['kind'] = 'text';
  if (found < FEW_LETTERS * texts.size) {
    const seen = await seenOnPages(doc, names);
    if (seen === 'pictures' || (found === 0 && seen === 'drawings')) kind = 'unreadable';
    else if (found === 0) kind = 'empty';
  } else if (withoutText.length > texts.size / 2) {
    kind = 'unreadable';
  }

  const blocks = [`[Text of a PDF with ${pages} ${pages === 1 ? 'page' : 'pages'}. Pictures in it are not included.]`];
  for (let n = 1; n <= pages; n += 1) {
    const page = texts.get(n);
    if (page) {
      const note = page.text ? page.garbled && '[Many letters on this page could not be read.]' : '[There is no text on this page. It can be a picture or a scan.]';
      blocks.push([pageMark(n, pages), note, page.text].filter(Boolean).join('\n'));
    } else if (texts.has(n - 1)) {
      blocks.push(leftOutMark(front, back));
    }
  }
  return { text: blocks.join('\n\n'), pages, withoutText, kind };
}
