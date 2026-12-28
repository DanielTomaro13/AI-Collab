import { useCallback, useEffect, useRef } from 'react';
import type { AttachmentInput } from '../../shared/types.js';
import { resizeImageFile } from './image-resize.js';
import { checkPdf, loadPdfReader, pagesWithoutText, pdfText, sentAsPictures } from './pdf-files.js';

/** A PDF that is not ready to be sent yet. */
export interface PendingPdf {
  id: string;
  name: string;
  step: 'reading' | 'password' | 'unreadable';
  /** Pages that are done while it is read. */
  done: number;
  /** All of its pages, once that is known. */
  pages: number;
  /** The last password did not open it. */
  wrongPassword: boolean;
  /** Pictures that are being made of its pages. */
  pictures: number;
}

/** What a PDF turns into. */
export interface PdfPart {
  attachment: AttachmentInput;
  previewUrl?: string;
  /** Something the owner should know before it is sent. */
  note?: string;
}

/** Shows how far a PDF is, or puts its parts in its place. An empty list takes it away. */
export type ChangePdf = (id: string, next: Partial<PendingPdf> | PdfPart[]) => void;

interface Job {
  file: File;
  stop: AbortController;
  /** Only kept here, and only until the PDF is ready. */
  password?: string;
}

/** Reads the PDFs that were added to messages, one after the other to spare the memory of a phone. */
export function usePendingPdfs(change: ChangePdf, onProblem: (text: string) => void) {
  const jobs = useRef(new Map<string, Job>());
  const line = useRef(Promise.resolve());
  useEffect(() => {
    const open = jobs.current;
    return () => open.forEach((job) => job.stop.abort());
  }, []);

  /** Runs when its turn comes. What it returns is shown, unless the PDF was taken away meanwhile. */
  const queue = useCallback(
    (id: string, work: (job: Job, onPage: (done: number) => void) => Promise<Partial<PendingPdf> | PdfPart[]>) => {
      line.current = line.current.then(async () => {
        const job = jobs.current.get(id);
        if (!job || job.stop.signal.aborted) return;
        let next: Partial<PendingPdf> | PdfPart[] = [];
        let problem: string | null = null;
        try {
          next = await work(job, (done) => !job.stop.signal.aborted && change(id, { done }));
        } catch (err) {
          problem = err instanceof Error ? err.message : `"${job.file.name}" could not be added.`;
        }
        if (job.stop.signal.aborted) return;
        if (Array.isArray(next)) jobs.current.delete(id);
        change(id, next);
        if (problem) onProblem(problem);
      });
    },
    [change, onProblem]
  );

  const read = useCallback(
    (id: string) =>
      queue(id, async (job, onPage) => {
        const { file, password } = job;
        await checkPdf(file);
        const { readPdf } = await loadPdfReader();
        const found = await readPdf(file, { password, signal: job.stop.signal, onPage });
        if (found.kind === 'password') return { step: 'password', wrongPassword: found.wrong };
        if (found.kind === 'unreadable') return { step: 'unreadable', pages: found.pages };
        const note = pagesWithoutText(file.name, found.withoutText);
        return [{ attachment: await pdfText(file.name, found.text), ...(note ? { note } : {}) }];
      }),
    [queue]
  );

  const add = useCallback(
    (file: File): PendingPdf => {
      const id = `pdf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      jobs.current.set(id, { file, stop: new AbortController() });
      read(id);
      return { id, name: file.name, step: 'reading', done: 0, pages: 0, wrongPassword: false, pictures: 0 };
    },
    [read]
  );

  const unlock = useCallback(
    (id: string, password: string) => {
      const job = jobs.current.get(id);
      if (!job) return;
      job.password = password;
      change(id, { step: 'reading', done: 0 });
      read(id);
    },
    [change, read]
  );

  /** Makes pictures of the first pages, with a few words for the agents about which pages they are. */
  const draw = useCallback(
    ({ id, pages }: PendingPdf, count: number) => {
      change(id, { step: 'reading', done: 0, pictures: count });
      queue(id, async ({ file, password, stop }, onPage) => {
        const { drawPages } = await loadPdfReader();
        const parts: PdfPart[] = [
          { attachment: await pdfText(file.name, sentAsPictures(count, pages)) },
        ];
        for (const picture of await drawPages(file, { password, signal: stop.signal, onPage }, count)) {
          parts.push(await resizeImageFile(picture));
        }
        return parts;
      });
    },
    [change, queue]
  );

  const remove = useCallback(
    (id: string) => {
      jobs.current.get(id)?.stop.abort();
      jobs.current.delete(id);
      change(id, []);
    },
    [change]
  );

  return { add, unlock, draw, remove };
}
