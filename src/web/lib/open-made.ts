import type { MadeFile } from '../../shared/machines.js';
import type { FullscreenContent } from '../components/MarkdownView.js';
import { machinesApi } from './api-machines.js';
import { blobToBase64 } from './image-resize.js';
import { fileNameOf, plainOutput, type waysToOpen } from './machines.js';
import { loadPdfReader } from './pdf-files.js';

/** So many pages of a PDF are drawn. All of them would take a phone long, and the file can be saved. */
const PAGES = 20;

const addressOf = async (picture: File): Promise<string> => `data:${picture.type};base64,${await blobToBase64(picture)}`;

/**
 * A finished file as the app shows it: a picture as a picture, a PDF as pictures of its pages, and everything else as
 * plain text. It is never opened as a page, whatever is in it.
 */
export async function openMade(file: MadeFile, way: NonNullable<ReturnType<typeof waysToOpen>>): Promise<FullscreenContent> {
  const title = fileNameOf(file.name);
  const found = await machinesApi.made(file.id, title);
  if (way === 'text') {
    const note = /\.html?$/i.test(title) ? { note: 'This is a web page, shown as text. Save the file to see it as a page.' } : {};
    return { kind: 'file', title, codeText: plainOutput(await found.text()), ...note };
  }
  if (way === 'picture') return { kind: 'image', title, imageUrl: await addressOf(found) };
  const { drawPages } = await loadPdfReader();
  let pages: File[];
  try {
    // One more than is shown, to know whether there are more.
    pages = await drawPages(found, { signal: new AbortController().signal }, PAGES + 1);
  } catch {
    throw new Error('This PDF cannot be shown here. Save it to open it in another app.');
  }
  return {
    kind: 'pages', title, pageUrls: await Promise.all(pages.slice(0, PAGES).map(addressOf)),
    ...(pages.length > PAGES ? { note: `These are the first ${PAGES} pages. Save the file for all of them.` } : {}),
  };
}
