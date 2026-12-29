import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, ERROR_CODES } from '../shared/errors.js';
import { plainFileName } from '../shared/file-name.js';
import { isTextFile, TEXT_FILE_MIME } from '../shared/text-files.js';
import type { AttachmentInfo, AttachmentInput, AttachmentRecord } from '../shared/types.js';
import type { Repository } from './db/repo.js';
import { prepareTextFiles, type TextFileRules } from './text-files.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const EXTENSIONS: Record<AttachmentInput['mimeType'], string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'text/plain': '.txt',
};
/** The name of the stored text also says that it is not the whole file. */
const SHORTENED_EXTENSION = '.short.txt';

/** Files are named after the id of their row. Anything else in the folder is not ours to remove. */
const STORED_FILE_RE = /^([0-9a-f-]{36})\.(png|jpg|webp|gif|(?:short\.)?txt)$/;

/** How long a file without a row is kept: long enough to undo a restore of an older backup. */
const UNREFERENCED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

interface FileToStore {
  filename: string;
  mimeType: AttachmentInput['mimeType'];
  extension: string;
  content: Buffer | string;
  sizeBytes: number;
}

function toPicture(input: AttachmentInput): FileToStore {
  const { filename, mimeType } = input;
  const content = Buffer.from(input.dataBase64, 'base64');
  if (content.length === 0 || content.length > MAX_IMAGE_BYTES) {
    throw new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Attachment exceeds maximum allowed decoded size (5 MB) or is empty.',
      status: 400,
      retryable: false,
    });
  }
  return { filename, mimeType, extension: EXTENSIONS[mimeType], content, sizeBytes: content.length };
}

/**
 * Writes pictures and text files to the private attachments folder. The run that is started with
 * them adds their rows. `notices` say what was changed in a text file.
 */
export function saveAttachments(
  attachmentsDir: string,
  inputs: readonly AttachmentInput[],
  rules: TextFileRules,
): { attachments: AttachmentRecord[]; notices: string[] } {
  if (inputs.length === 0) return { attachments: [], notices: [] };
  const named = inputs.map((i) => ({ ...i, filename: plainFileName(i.filename).slice(0, 200) }));
  const { files, notices } = prepareTextFiles(named.filter(isTextFile), rules);
  const toStore: FileToStore[] = [
    ...named.filter((input) => !isTextFile(input)).map(toPicture),
    ...files.map((file) => ({
      filename: file.filename,
      mimeType: TEXT_FILE_MIME,
      extension: file.shortened ? SHORTENED_EXTENSION : EXTENSIONS[TEXT_FILE_MIME],
      content: file.text,
      sizeBytes: file.sizeBytes,
    } as const)),
  ];

  fs.mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync(attachmentsDir);
  const now = Date.now();
  const saved: AttachmentRecord[] = [];
  try {
    for (const { extension, content, ...facts } of toStore) {
      const id = crypto.randomUUID();
      const storagePath = path.join(dir, `${id}${extension}`);
      saved.push({ ...facts, id, messageId: '', storagePath, createdAt: now });
      fs.writeFileSync(storagePath, content, { mode: 0o600 });
    }
  } catch (err) {
    removeAttachmentFiles(saved.map((a) => a.storagePath));
    throw err;
  }
  return { attachments: saved, notices };
}

/** Copies pictures and files for a message that asks the same again. A shortened text stays what it was. */
export function copyAttachments(
  attachmentsDir: string,
  stored: readonly AttachmentRecord[],
): AttachmentRecord[] {
  const copies: AttachmentRecord[] = [];
  try {
    for (const original of stored) {
      const id = crypto.randomUUID();
      const extension = STORED_FILE_RE.exec(path.basename(original.storagePath))?.[2];
      if (!extension) throw new Error('Not a stored attachment.');
      const storagePath = path.join(fs.realpathSync(attachmentsDir), `${id}.${extension}`);
      copies.push({ ...original, id, messageId: '', storagePath, createdAt: Date.now() });
      fs.copyFileSync(original.storagePath, storagePath, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(storagePath, 0o600);
    }
  } catch {
    removeAttachmentFiles(copies.map((a) => a.storagePath));
    throw new AppError({
      code: ERROR_CODES.NOT_FOUND,
      message: 'A picture or file of this question is no longer there. Write the question again without it.',
      status: 409,
    });
  }
  return copies;
}

/** Best effort: a file that is still there is found by the next sweep. */
export function removeAttachmentFiles(storagePaths: readonly string[]): void {
  for (const storagePath of storagePaths) {
    try {
      fs.rmSync(storagePath, { force: true });
    } catch {
      // See above
    }
  }
}

/** Removes files that belong to no message, such as those of a server that was cut off. */
export function removeUnreferencedAttachments(
  attachmentsDir: string,
  repo: Pick<Repository, 'getAttachment'>,
  nowMs = Date.now(),
): number {
  let removed = 0;
  for (const entry of fs.readdirSync(attachmentsDir, { withFileTypes: true })) {
    const id = entry.isFile() ? STORED_FILE_RE.exec(entry.name)?.[1] : undefined;
    if (!id || repo.getAttachment(id)) continue;
    const file = path.join(attachmentsDir, entry.name);
    // A file that was copied from another Mac keeps its old date there, but not in `ctimeMs`.
    const { mtimeMs, ctimeMs } = fs.statSync(file);
    if (nowMs - Math.max(mtimeMs, ctimeMs) < UNREFERENCED_KEEP_MS) continue;
    fs.rmSync(file, { force: true });
    removed += 1;
  }
  return removed;
}

/** Starts the time above again for every file, because a restore can leave many without a row. */
export function keepAttachmentsAfterRestore(attachmentsDir: string, nowMs = Date.now()): void {
  if (!fs.existsSync(attachmentsDir)) return;
  for (const entry of fs.readdirSync(attachmentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !STORED_FILE_RE.test(entry.name)) continue;
    fs.utimesSync(path.join(attachmentsDir, entry.name), nowMs / 1000, nowMs / 1000);
  }
}

/** What a client may know about a picture or file. Where it is stored stays here. */
export function attachmentInfo(attachment: AttachmentRecord): AttachmentInfo {
  const { id, messageId, filename, mimeType, sizeBytes, storagePath } = attachment;
  const shortened = storagePath.endsWith(SHORTENED_EXTENSION);
  return { id, messageId, filename, mimeType, sizeBytes, ...(shortened ? { shortened } : {}) };
}

/** The pictures among them, the only ones that adapters are given. Undefined when there are none. */
export function picturesAmong(attachments: readonly AttachmentRecord[] | undefined): AttachmentRecord[] | undefined {
  const pictures = attachments?.filter((a) => !isTextFile(a)) ?? [];
  return pictures.length > 0 ? pictures : undefined;
}
