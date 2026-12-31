import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { plainFileName } from '../../shared/file-name.js';
import { MACHINE_LIMITS, type GivenFile } from '../../shared/machines.js';
import { isTextFileName, MAX_TEXT_FILE_BYTES } from '../../shared/text-files.js';
import { applySecretGuardToStoredText, type SecretGuardMode } from '../hooks/secret-guard.js';
import { assertNotForSecrets, decodeText } from '../text-files.js';
import { madeDirOf } from './keeper.js';
import { MachineStore } from './store.js';

/**
 * Files on their way into a workspace. They can be of any kind. What no conversation takes because of a password or a key does
 * not get in here either, and else the app never opens one. On the Mac each lies under its id, so what it is called is only
 * ever shown, or used inside the machine.
 */

const NAME_CHARS = 120;
const KEEP_UNSENT_MS = 24 * 60 * 60_000;
const { fileInBytes, filesInMessage } = MACHINE_LIMITS;

const refuse = (message: string, status: number): AppError => new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status });

/** One part of a path, not hidden and not too long. The end stays, because it says what kind of file this is. */
export function nameFor(given: string): string {
  const name = plainFileName(given.split(/[/\\]/).at(-1) ?? '').replace(/\p{Cs}/gu, '_').replace(/^[.\s]+/, '').trimEnd();
  const chars = [...name];
  const end = [...path.extname(name)].slice(0, 20);
  return chars.length <= NAME_CHARS ? name || 'file' : [...chars.slice(0, NAME_CHARS - end.length), ...end].join('');
}

export const givenPath = (madeDir: string, { id, threadId }: { id: string; threadId: string }): string => path.join(madeDirOf(madeDir, threadId), id);

/** A file goes in whole or not at all, so where a key would only be taken out of a text, the file stays out. */
function lookForKeys(name: string, bytes: Buffer, mode: SecretGuardMode): string | undefined {
  const text = decodeText(bytes);
  return text ? applySecretGuardToStoredText(text, mode === 'redact' ? 'block' : mode, `The file "${name}"`).notice : undefined;
}

/** Writes it down before its message is sent. When this fails, there is no file. */
export async function keepGiven(
  { store, madeDir, secretGuardMode, now }: { store: MachineStore; madeDir: string; secretGuardMode: SecretGuardMode; now(): number },
  threadId: string, name: string, pieces: AsyncIterable<Uint8Array>,
): Promise<{ file: GivenFile; notice?: string }> {
  assertNotForSecrets(name, secretGuardMode);
  const id = MachineStore.newGivenId();
  const to = givenPath(madeDir, { id, threadId });
  await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  const file = await fsp.open(to, 'wx', 0o600);
  let bytes = 0;
  try {
    for await (const piece of pieces) {
      if ((bytes += piece.length) > fileInBytes) throw refuse(`A file can have ${fileInBytes / 1024 ** 2} MB.`, 413);
      await file.writeFile(piece);
    }
    await file.close();
    const isLookedInto = secretGuardMode !== 'off' && isTextFileName(name) && bytes <= MAX_TEXT_FILE_BYTES;
    const notice = isLookedInto ? lookForKeys(name, await fsp.readFile(to), secretGuardMode) : undefined;
    return { file: store.addGiven({ id, threadId, name: nameFor(name), bytes }, now()), ...(notice ? { notice } : {}) };
  } catch (error) {
    await file.close().catch(() => {});
    await fsp.rm(to, { force: true });
    throw error;
  }
}

/** The files of a message for another one with the same question, because each message keeps its own. */
export async function giveAgain({ store, madeDir, now }: { store: MachineStore; madeDir: string; now(): number }, threadId: string, messageId: string): Promise<string[]> {
  const ids: string[] = [];
  for (const file of store.givenIn(threadId).filter((one) => one.messageId === messageId)) {
    const id = MachineStore.newGivenId();
    const to = givenPath(madeDir, { id, threadId });
    // Without a whole copy it is missed when it should go in, and the owner hears it there.
    await fsp.copyFile(givenPath(madeDir, { id: file.id, threadId }), to, fs.constants.COPYFILE_EXCL).catch(() => fsp.rm(to, { force: true }));
    ids.push(store.addGiven({ id, threadId, name: file.name, bytes: file.bytes }, now()).id);
  }
  return ids;
}

export async function dropGiven({ store, madeDir }: { store: MachineStore; madeDir: string }, which: Parameters<MachineStore['dropGiven']>[0]): Promise<void> {
  for (const file of store.dropGiven(which)) await fsp.rm(givenPath(madeDir, file), { force: true });
}

/** Chosen for a message that was never sent. */
export const dropOldGiven = (o: { store: MachineStore; madeDir: string }, now: number): Promise<void> => dropGiven(o, { before: now - KEEP_UNSENT_MS });

/** Belongs into the same step as the message itself. */
export function sendGiven(store: MachineStore, threadId: string, messageId: string, ids: readonly string[]): void {
  if (ids.length > filesInMessage) throw refuse(`A message can have ${filesInMessage} files.`, 422);
  if (!store.sendGiven(threadId, messageId, ids)) throw refuse('One of the files is not there any more. Choose it again.', 409);
}
