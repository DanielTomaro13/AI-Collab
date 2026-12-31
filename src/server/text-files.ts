import { AppError, ERROR_CODES } from '../shared/errors.js';
import {
  isPdfName,
  isTextFile,
  isTextFileName,
  MAX_TEXT_FILE_BYTES,
  MAX_TEXT_FILES,
  TEXT_FILE_MIME,
} from '../shared/text-files.js';
import type { AttachmentInput } from '../shared/types.js';
import { applySecretGuardToStoredText, type SecretGuardMode } from './hooks/secret-guard.js';
import { pagesLeft, shortenPdfText } from './pdf-text.js';
import { isSecretPath } from './sandbox/secret-files.js';

export interface TextFileRules {
  secretGuardMode: SecretGuardMode;
  /** Most text of all files of one message together, in bytes of UTF-8. */
  maxTextBytes: number;
}

export interface PreparedTextFile {
  filename: string;
  /** Exactly what the agents get, and what the owner sees when the file is opened. */
  text: string;
  /** Size of the file as it was added. */
  sizeBytes: number;
  shortened: boolean;
}

const refused = (message: string): AppError =>
  new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 400, retryable: false });

/** The 32 places where Windows-1252 differs from Latin-1. Node 22.16 reads them as control characters. */
const WINDOWS_1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
const readWindows1252 = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('latin1').replace(/[\u0080-\u009f]/g, (c) => WINDOWS_1252[c.charCodeAt(0) - 0x80]!);

/** Reads UTF-8 and UTF-16, and what older programs on Windows write. Null when it is not text. */
export function decodeText(bytes: Buffer): string | null {
  const decode = (encoding: string, fatal = false) => new TextDecoder(encoding, { fatal }).decode(bytes);
  const [first, second] = bytes;
  let text: string;
  if (first === 0xff && second === 0xfe) text = decode('utf-16le');
  else if (first === 0xfe && second === 0xff) text = decode('utf-16be');
  else {
    try {
      text = decode('utf-8', true);
    } catch {
      text = readWindows1252(bytes);
    }
  }
  return text.includes('\0') ? null : text.replace(/\r\n?/g, '\n').trimEnd();
}

/** The most that one of these sizes may keep so that all fit into `total`. Small ones stay whole. */
function fairCap(sizes: readonly number[], total: number): number {
  let left = total;
  const ascending = [...sizes].sort((a, b) => a - b);
  for (const [i, size] of ascending.entries()) {
    const cap = Math.floor(left / (ascending.length - i));
    if (size > cap) return cap;
    left -= size;
  }
  return Infinity;
}

/** Keeps the first three quarters of the room and the last one, in whole lines where there are any. */
export function shortenText(text: string, maxBytes: number): string {
  let short = text;
  let room = text.length;
  for (let bytes = Buffer.byteLength(text); bytes > maxBytes && room > 0; bytes = Buffer.byteLength(short)) {
    room = Math.floor(room * (maxBytes / bytes) * 0.99);
    const headRoom = Math.floor(room * 0.75);
    const tailRoom = room - headRoom;
    const cutHead = text.slice(0, headRoom);
    const cutTail = text.slice(text.length - tailRoom);
    // A line that is longer than half of its part is cut where the room ends.
    const lastBreak = cutHead.lastIndexOf('\n');
    const firstBreak = cutTail.indexOf('\n');
    const head = lastBreak > headRoom / 2 ? cutHead.slice(0, lastBreak) : cutHead;
    const tail = firstBreak >= 0 && firstBreak < tailRoom / 2 ? cutTail.slice(firstBreak + 1) : cutTail;
    short = `${head}\n\n[... ${text.length - head.length - tail.length} characters left out here ...]\n\n${tail}`;
  }
  return short;
}

type NamedText = Pick<PreparedTextFile, 'filename' | 'text'>;

/** Of a PDF whole pages are kept where that is possible. */
function shorten({ filename, text }: NamedText, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  return (isPdfName(filename) && shortenPdfText(text, maxBytes)) || shortenText(text, maxBytes);
}

/** The pages that the agents get of a PDF, when some are missing. */
const pagesIn = ({ filename, text }: NamedText): string | null => (isPdfName(filename) ? pagesLeft(text) : null);

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** By its name alone. */
export function assertNotForSecrets(name: string, mode: SecretGuardMode): void {
  if (mode === 'off' || !isSecretPath(name)) return;
  throw new AppError({
    code: ERROR_CODES.SECRET_DETECTED,
    message: `"${name}" is a file for passwords or keys, so it was not sent.`,
    status: 422,
    retryable: false,
    actionHint: 'Take the file out, then send the message again.',
  });
}

/**
 * Turns the files of a message into text for the agents. Throws an error for the owner to read when
 * one of them cannot be used. `notices` say what was changed.
 */
export function prepareTextFiles(
  inputs: readonly AttachmentInput[],
  rules: TextFileRules,
): { files: PreparedTextFile[]; notices: string[] } {
  if (inputs.length > MAX_TEXT_FILES) {
    throw refused(`A message can have up to ${MAX_TEXT_FILES} files besides pictures.`);
  }
  const notices: string[] = [];
  const whole = inputs.map(({ filename: name, dataBase64 }) => {
    const isPdf = isPdfName(name);
    if (!isPdf && !isTextFileName(name)) throw refused(`"${name}" is not a text file, so it cannot be added.`);
    assertNotForSecrets(name, rules.secretGuardMode);
    const bytes = Buffer.from(dataBase64, 'base64');
    if (bytes.length > MAX_TEXT_FILE_BYTES) {
      throw refused(`"${name}" is too big. A text file can have up to ${MAX_TEXT_FILE_BYTES / 1024} KB.`);
    }
    // The app reads a PDF on the device it is added on. This Mac never opens one.
    if (isPdf && bytes.subarray(0, 1024).includes('%PDF-')) {
      throw refused(`Only the text of "${name}" can be sent. Add the PDF in the app, which reads it for you.`);
    }
    const text = decodeText(bytes);
    if (text === null) throw refused(`"${name}" does not hold text, so the agents cannot read it.`);
    if (!text) throw refused(`"${name}" is empty.`);
    const guarded = applySecretGuardToStoredText(text, rules.secretGuardMode, `The file "${name}"`);
    if (guarded.notice) notices.push(guarded.notice);
    return { filename: name, text: guarded.text, sizeBytes: bytes.length };
  });

  const cap = fairCap(whole.map((file) => Buffer.byteLength(file.text)), rules.maxTextBytes);
  const files = whole.map((file) => {
    const text = shorten(file, cap);
    return { ...file, text, shortened: text !== file.text || pagesIn({ ...file, text }) !== null };
  });
  const long: string[] = [];
  for (const file of files.filter((f) => f.shortened)) {
    const pages = pagesIn(file);
    if (pages) notices.push(`"${file.filename}" is long, so the agents only get ${pages}. Open it to see what they got.`);
    else long.push(file.filename);
  }
  if (long.length > 0) {
    notices.push(
      `${quoted(long)} ${long.length > 1 ? 'are' : 'is'} long, so the agents only get the beginning and the end. Open ${long.length > 1 ? 'them' : 'it'} to see what they got.`,
    );
  }
  return { files, notices };
}

/**
 * The files of a message that is stored before it is sent: refused for the same reasons, and without
 * what the check for secrets takes out. They are shortened when the message is sent.
 */
export function withCheckedFiles(
  inputs: readonly AttachmentInput[],
  secretGuardMode: SecretGuardMode,
): AttachmentInput[] {
  const { files } = prepareTextFiles(inputs.filter(isTextFile), { secretGuardMode, maxTextBytes: Infinity });
  return [
    ...inputs.filter((input) => !isTextFile(input)),
    ...files.map(({ filename, text, sizeBytes }) => ({
      filename,
      mimeType: TEXT_FILE_MIME,
      sizeBytes,
      dataBase64: Buffer.from(text).toString('base64'),
    } as const)),
  ];
}
