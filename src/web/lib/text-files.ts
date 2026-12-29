import { plainFileName } from '../../shared/file-name.js';
import { isTextFileName, MAX_TEXT_FILE_BYTES, TEXT_FILE_MIME } from '../../shared/text-files.js';
import type { AttachmentInput } from '../../shared/types.js';
import { blobToBase64 } from './image-resize.js';

const MAX_NAME_LENGTH = 120;

export function formatFileSize(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** A file as it is added. Its name comes from anywhere, and it is shown in the middle of sentences. */
export function withPlainName(file: File): File {
  const name = plainFileName(file.name);
  return name === file.name ? file : new File([file], name, { type: file.type });
}

/** The end of the name says what kind of file it is, so a long one is cut before that. */
function shortName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name;
  const ending = name.slice(name.lastIndexOf('.'));
  return name.slice(0, MAX_NAME_LENGTH - ending.length) + ending;
}

export async function toTextAttachment(name: string, content: Blob): Promise<AttachmentInput> {
  return {
    filename: shortName(name),
    mimeType: TEXT_FILE_MIME,
    dataBase64: await blobToBase64(content),
    sizeBytes: content.size,
  };
}

/** Reads a file for the message box. The error of one that cannot be sent is for the owner to read. */
export async function readTextFile(file: File): Promise<AttachmentInput> {
  if (!isTextFileName(file.name)) {
    throw new Error(
      `"${file.name}" cannot be added. You can add pictures, PDFs and text files, such as .txt, .md or .csv.`
    );
  }
  if (file.size === 0) throw new Error(`"${file.name}" is empty.`);
  if (file.size > MAX_TEXT_FILE_BYTES) {
    throw new Error(
      `"${file.name}" is too big. A text file can have up to ${formatFileSize(MAX_TEXT_FILE_BYTES)}.`
    );
  }
  return toTextAttachment(file.name, file).catch(() => {
    throw new Error(`"${file.name}" could not be read. Try again.`);
  });
}
