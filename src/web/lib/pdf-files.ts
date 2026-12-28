import { isPdfName } from '../../shared/text-files.js';
import type { AttachmentInput } from '../../shared/types.js';
import { toTextAttachment } from './text-files.js';

/** A phone has to hold the whole file and what is read from it. */
const MAX_PDF_MB = 30;

export const PDF_PART_FAILED =
  'The part of the app that reads PDFs did not load. Check the connection to your Mac, then add the PDF again. If that does not help, reload the app.';

/** Something about a PDF that the owner can read and act on. */
export class PdfProblem extends Error {}

export type PdfOutcome =
  | { kind: 'text'; text: string; pages: number; withoutText: number[] }
  | { kind: 'password'; wrong: boolean }
  /** A scan or a drawing: there is no text, but its pages can be sent as pictures. */
  | { kind: 'unreadable'; pages: number };

export interface PdfOptions {
  password?: string;
  signal: AbortSignal;
  /** Called with the number of pages that are done. */
  onPage?: (count: number) => void;
}

export const isPdf = (file: File): boolean => file.type === 'application/pdf' || isPdfName(file.name);

/** Finds out before anything is loaded whether a file can be a PDF. */
export async function checkPdf(file: File): Promise<void> {
  if (file.size === 0) throw new PdfProblem(`"${file.name}" is empty.`);
  if (file.size > MAX_PDF_MB * 1024 * 1024) {
    throw new PdfProblem(`"${file.name}" is too big. A PDF can have up to ${MAX_PDF_MB} MB.`);
  }
  const start = await file.slice(0, 1024).text().catch(() => {
    throw new PdfProblem(`"${file.name}" could not be opened. Add it again.`);
  });
  if (!start.includes('%PDF-')) {
    throw new PdfProblem(`"${file.name}" is not really a PDF, so it cannot be read.`);
  }
}

/** The part that reads PDFs. It is large, so it comes when the first PDF is added. */
export const loadPdfReader = () =>
  import('./pdf-reader.js').catch(() => {
    throw new PdfProblem(PDF_PART_FAILED);
  });

/** The text of a PDF goes the way of a text file, under the name of the PDF. */
export const pdfText = (name: string, text: string): Promise<AttachmentInput> =>
  toTextAttachment(isPdfName(name) ? name : `${name}.pdf`, new Blob([text]));

/** For example "2", "2 and 3" or "2 to 5 and 9". */
export function pageList(pages: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else ranges.push([page, page]);
  }
  const parts = ranges.flatMap(([from, to]) => (to === from + 1 ? [`${from}`, `${to}`] : [from === to ? `${from}` : `${from} to ${to}`]));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts.join('');
}

/** What the owner should know about pages that the agents cannot read. */
export function pagesWithoutText(name: string, pages: readonly number[]): string | null {
  if (pages.length === 0) return null;
  const which = pages.length > 1 ? `Pages ${pageList(pages)} of "${name}" have` : `Page ${pages[0]} of "${name}" has`;
  return `${which} no text that can be read, so the agents will not know what is there.`;
}

/** Tells the agents which pages of a PDF they see as pictures. */
export function sentAsPictures(sent: number, pages: number): string {
  const added =
    sent < pages
      ? `Only ${sent === 1 ? 'page 1 was added, as a picture' : `pages 1 to ${sent} were added, as pictures`}.`
      : pages === 1
        ? 'It was added as a picture.'
        : 'They were added as pictures.';
  return `[This PDF has ${pages} ${pages === 1 ? 'page' : 'pages'} and no text that can be read. ${added}]`;
}
