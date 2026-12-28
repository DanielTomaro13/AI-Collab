import { z } from 'zod';
import { AttachmentInputSchema } from './types.js';

/** Text files that can be added to a message. Office files are not text. */
export const TEXT_FILE_MIME = 'text/plain';
export const MAX_TEXT_FILES = 3;
export const MAX_TEXT_FILE_BYTES = 500 * 1024;
/** Most text that agents get from the files of one message. Longer files are shortened to fit. */
export const MAX_FILE_TEXT_BYTES = 48_000;

const EXTENSIONS = [
  'txt', 'text', 'md', 'markdown', 'rst', 'adoc', 'org', 'tex',
  'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties',
  'log', 'diff', 'patch', 'srt', 'vtt', 'ics', 'vcf',
  'html', 'htm', 'css', 'scss', 'less', 'vue', 'svelte',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx',
  'py', 'rb', 'php', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'swift', 'm', 'mm',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'go', 'rs', 'zig', 'dart', 'lua', 'pl', 'r', 'jl', 'ex', 'exs', 'hs',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'sql', 'graphql', 'proto',
] as const;
const KNOWN = new Set<string>(EXTENSIONS);

/** For the file picker of a browser. */
export const TEXT_FILE_ACCEPT = EXTENSIONS.map((ext) => `.${ext}`).join(',');

/** Decides by the name, because browsers report many types for the same kind of file, or none. */
export function isTextFileName(name: string): boolean {
  return KNOWN.has(/\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? '');
}

export const isTextFile = (file: { mimeType: string }): boolean => file.mimeType === TEXT_FILE_MIME;

/** Of a PDF only the text is sent. The browser reads it, and the text keeps the name of the PDF. */
export const isPdfName = (name: string): boolean => /\.pdf$/i.test(name.trim());

/** Stands above the text of each page of a PDF. */
export const pageMark = (page: number, pages: number): string => `[Page ${page} of ${pages}]`;

export const leftOutMark = (from: number, to: number): string =>
  from === to ? `[Page ${from} is left out here]` : `[Pages ${from} to ${to} are left out here]`;

export const MAX_PICTURES_PER_MESSAGE = 4;

/** What can go with one message, whether it is sent now or later. */
export const MessageAttachmentsSchema = z
  .array(AttachmentInputSchema)
  .max(MAX_PICTURES_PER_MESSAGE + MAX_TEXT_FILES)
  .refine((list) => list.filter((a) => !isTextFile(a)).length <= MAX_PICTURES_PER_MESSAGE);
