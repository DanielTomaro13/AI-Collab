import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, ERROR_CODES } from '../shared/errors.js';
import type { AttachmentInfo, AttachmentInput, AttachmentRecord } from '../shared/types.js';
import type { Repository } from './db/repo.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const EXTENSIONS: Record<AttachmentInput['mimeType'], string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/** Files are named after the id of their row. Anything else in the folder is not ours to remove. */
const STORED_FILE_RE = /^([0-9a-f-]{36})\.(?:png|jpg|webp|gif)$/;

/** How long a file without a row is kept: long enough to undo a restore of an older backup. */
const UNREFERENCED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Writes images to the private attachments folder. The run that is started with them adds their rows. */
export function saveAttachments(
  attachmentsDir: string,
  inputs: readonly AttachmentInput[],
): AttachmentRecord[] {
  if (inputs.length === 0) return [];
  fs.mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync(attachmentsDir);
  const now = Date.now();
  const saved: AttachmentRecord[] = [];
  try {
    for (const input of inputs) {
      const bytes = Buffer.from(input.dataBase64, 'base64');
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'Attachment exceeds maximum allowed decoded size (5 MB) or is empty.',
          status: 400,
          retryable: false,
        });
      }
      const id = crypto.randomUUID();
      const storagePath = path.join(dir, `${id}${EXTENSIONS[input.mimeType]}`);
      saved.push({
        id,
        messageId: '',
        filename: input.filename.replace(/[/\\\0]/g, '_').slice(0, 200),
        mimeType: input.mimeType,
        sizeBytes: bytes.length,
        storagePath,
        createdAt: now,
      });
      fs.writeFileSync(storagePath, bytes, { mode: 0o600 });
    }
  } catch (err) {
    removeAttachmentFiles(saved.map((a) => a.storagePath));
    throw err;
  }
  return saved;
}

/** Copies images for a message that asks the same again. */
export function copyAttachments(
  attachmentsDir: string,
  stored: readonly AttachmentRecord[],
): AttachmentRecord[] {
  let inputs: AttachmentInput[];
  try {
    inputs = stored.map(({ filename, mimeType, sizeBytes, storagePath }) => ({
      filename,
      mimeType: mimeType as AttachmentInput['mimeType'],
      sizeBytes,
      dataBase64: fs.readFileSync(storagePath).toString('base64'),
    }));
  } catch {
    throw new AppError({
      code: ERROR_CODES.NOT_FOUND,
      message: 'A picture of this question is no longer there. Write the question again without it.',
      status: 409,
    });
  }
  return saveAttachments(attachmentsDir, inputs);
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

/** Removes images that belong to no message, such as those of a server that was cut off. */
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
    if (nowMs - fs.statSync(file).mtimeMs < UNREFERENCED_KEEP_MS) continue;
    fs.rmSync(file, { force: true });
    removed += 1;
  }
  return removed;
}

/** Starts the time above again for every image, because a restore can leave many without a row. */
export function keepAttachmentsAfterRestore(attachmentsDir: string, nowMs = Date.now()): void {
  if (!fs.existsSync(attachmentsDir)) return;
  for (const entry of fs.readdirSync(attachmentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !STORED_FILE_RE.test(entry.name)) continue;
    fs.utimesSync(path.join(attachmentsDir, entry.name), nowMs / 1000, nowMs / 1000);
  }
}

/** What a client may know about an image. Where it is stored stays here. */
export function attachmentInfo({ id, messageId, filename, mimeType, sizeBytes }: AttachmentRecord): AttachmentInfo {
  return { id, messageId, filename, mimeType, sizeBytes };
}
