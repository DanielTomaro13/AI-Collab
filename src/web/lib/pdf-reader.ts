/**
 * Opens PDF files in the browser. This part of the app is large, so it is only loaded when somebody
 * adds a PDF. The file itself never leaves the device: only its text or pictures of its pages do.
 */
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PDF_PART_FAILED, PdfProblem, type PdfOptions, type PdfOutcome } from './pdf-files.js';
import { readPages } from './pdf-pages.js';

/** Longest side of the picture of a page. */
const PICTURE_SIZE = 1600;
/** The largest picture that an iPhone can hold: 16 million dots of 4 bytes. */
const MAX_PICTURE_BYTES = 4 * 4096 * 4096;
/** So many seconds without progress mean that a file cannot be read. */
const PATIENCE = 40;
/** Character tables and readers for some pictures, which the build puts next to the app. */
const FILES = `/assets/pdfjs-${pdfjs.version}/`;

type Use<T> = (doc: PDFDocumentProxy, onProgress: () => void) => Promise<T>;

/** What the library says is for programmers. */
function problemWith(name: string, err: unknown): Error {
  if (err instanceof PdfProblem) return err;
  return new PdfProblem(
    err instanceof pdfjs.InvalidPDFException
      ? `"${name}" is damaged and cannot be read. Save or download it again, then add it again.`
      : `"${name}" could not be read here. It may be damaged, or this device needs a newer version of its software.`,
  );
}

/**
 * Opens a file in a worker of its own and always ends that worker. So a PDF that would keep a
 * program busy for ever costs some seconds and no more.
 */
async function withPdf<T>(file: File, { password, signal }: PdfOptions, use: Use<T>): Promise<T> {
  const data = await file.arrayBuffer().catch(() => {
    throw new PdfProblem(`"${file.name}" could not be opened. Add it again.`);
  });
  signal.throwIfAborted();
  const port = new Worker(workerUrl, { type: 'module' });
  const ended = new AbortController();
  let quiet = 0;
  const onProgress = () => {
    quiet = 0;
  };
  const stopped = new Promise<never>((_resolve, reject) => {
    const once = { signal: ended.signal };
    // Seconds in which the owner looks at something else do not count: the phone may stop the work.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') quiet += 1;
      if (quiet > PATIENCE) reject(new PdfProblem(`"${file.name}" takes too long to read, so it was not added.`));
    }, 1000);
    ended.signal.addEventListener('abort', () => clearInterval(timer));
    signal.addEventListener('abort', () => reject(signal.reason as Error), once);
    port.addEventListener('error', () => reject(new PdfProblem(PDF_PART_FAILED)), once);
  });
  const open = async () => {
    const files = new URL(FILES, location.href).href;
    const doc = await pdfjs.getDocument({
      data,
      ...(password === undefined ? {} : { password }),
      worker: pdfjs.PDFWorker.create({ port, verbosity: pdfjs.VerbosityLevel.ERRORS }),
      verbosity: pdfjs.VerbosityLevel.ERRORS,
      cMapUrl: `${files}cmaps/`,
      wasmUrl: `${files}wasm/`,
      // The rules of the app allow no WebAssembly. Some pictures have a slower reader without it.
      useWasm: false,
      useWorkerFetch: true,
      canvasMaxAreaInBytes: MAX_PICTURE_BYTES,
    }).promise;
    onProgress();
    return use(doc, onProgress);
  };
  try {
    return await Promise.race([open(), stopped]);
  } finally {
    ended.abort();
    port.terminate();
  }
}

/** Reads the text of a PDF, or says what is needed instead. */
export async function readPdf(file: File, options: PdfOptions): Promise<PdfOutcome> {
  try {
    return await withPdf(file, options, async (doc, onProgress) => {
      if (doc.numPages < 1) throw new PdfProblem(`"${file.name}" has no pages.`);
      const read = await readPages(doc, pdfjs.OPS, (count) => {
        onProgress();
        options.onPage?.(count);
      });
      if (read.kind === 'empty') throw new PdfProblem(`"${file.name}" is empty: there is nothing on its pages.`);
      return read.kind === 'unreadable'
        ? { kind: 'unreadable', pages: read.pages }
        : { kind: 'text', text: read.text, pages: read.pages, withoutText: read.withoutText };
    });
  } catch (err) {
    options.signal.throwIfAborted();
    if (err instanceof pdfjs.PasswordException) {
      return { kind: 'password', wrong: err.code === pdfjs.PasswordResponses.INCORRECT_PASSWORD };
    }
    throw problemWith(file.name, err);
  }
}

async function drawPage(doc: PDFDocumentProxy, pageNumber: number): Promise<Blob> {
  const page = await doc.getPage(pageNumber);
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: PICTURE_SIZE / Math.max(width, height) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  try {
    await page.render({ canvas, viewport }).promise;
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no picture'))), 'image/png');
    });
  } finally {
    page.cleanup();
    // An iPhone frees the memory of a picture late, unless it is made small.
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Draws the first pages, for agents that can look at pictures. */
export async function drawPages(file: File, options: PdfOptions, count: number): Promise<File[]> {
  const title = file.name.replace(/\.pdf$/i, '');
  try {
    return await withPdf(file, options, async (doc, onProgress) => {
      const pictures: File[] = [];
      for (let n = 1; n <= Math.min(count, doc.numPages); n += 1) {
        const picture = await drawPage(doc, n);
        pictures.push(new File([picture], `Page ${n} of ${title}.png`, { type: 'image/png' }));
        onProgress();
        options.onPage?.(n);
      }
      // Its letters were added to the page as fonts.
      await doc.cleanup();
      return pictures;
    });
  } catch (err) {
    options.signal.throwIfAborted();
    throw problemWith(file.name, err);
  }
}
