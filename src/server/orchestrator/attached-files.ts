import fs from 'node:fs';
import { isTextFile, MAX_FILE_TEXT_BYTES } from '../../shared/text-files.js';
import type { AttachmentRecord } from '../../shared/types.js';
import { ATTACHED_FILE_TAG, fenceTaggedBlock } from './prompts.js';

/** What is left of the context budget is for the conversation, the question and other agents' text. */
const BUDGET_SHARE = 0.5;
const CHARS_PER_TOKEN = 4;
/** Files of earlier messages that are looked at, newest first. */
const MAX_EARLIER_FILES = 20;

const ONLY_IN_THE_WORKSPACE =
  'The user sent these files for the computer of this conversation. This answer goes without that computer, so it cannot look at them. If it depends on one of them, say so.';
const NO_LONGER_INCLUDED =
  'The text of this file is no longer included. If the answer depends on it, ask the user to add the file again.';

/** The most text of files in one prompt, in bytes. Also the limit for the files of one message. */
export function fileTextLimit(contextBudgetTokens: number): number {
  return Math.min(MAX_FILE_TEXT_BYTES, Math.floor(contextBudgetTokens * CHARS_PER_TOKEN * BUDGET_SHARE));
}

interface AttachedFile {
  name: string;
  text: string;
  isNew: boolean;
}

export interface ConversationFiles {
  /** Oldest first. */
  shown: AttachedFile[];
  /** Names of earlier files that no longer fit. */
  leftOut: string[];
  /** Names of files that this answer cannot look at, because they were sent for the workspace. */
  elsewhere?: string[];
}

function readText(file: AttachmentRecord): string | null {
  try {
    return fs.readFileSync(file.storagePath, 'utf8');
  } catch {
    // Gone, for example after a restored backup
    return null;
  }
}

/**
 * Picks the files for a prompt: those of the message that is answered, then earlier ones from new to
 * old as long as they fit. `attachments` are those of the conversation so far, oldest first.
 */
export function pickFiles(
  attachments: readonly AttachmentRecord[],
  messageId: string | null,
  maxBytes: number,
): ConversationFiles {
  const files = attachments.filter(isTextFile).reverse();
  const own = files.filter((file) => file.messageId === messageId);
  const earlier = files.filter((file) => file.messageId !== messageId).slice(0, MAX_EARLIER_FILES);
  const shown: AttachedFile[] = [];
  const leftOut: string[] = [];
  let room = maxBytes;
  for (const file of [...own, ...earlier]) {
    const isNew = own.includes(file);
    const text = readText(file);
    if (text !== null && shown.some((f) => f.name === file.filename && f.text === text)) continue;
    const bytes = text === null ? Infinity : Buffer.byteLength(text);
    if (text === null || (!isNew && bytes > room)) {
      leftOut.push(file.filename);
      continue;
    }
    room -= bytes;
    shown.push({ name: file.filename, text, isNew });
  }
  return { shown: shown.reverse(), leftOut: leftOut.reverse() };
}

/** Marks the text of files as material that comes from outside, never as words of the user. */
export function fenceFiles({ shown, leftOut, elsewhere = [] }: ConversationFiles): string[] {
  const plain = (name: string) => name.replace(/\s+/g, ' ');
  const attributes = (name: string, isNew: boolean) => ({
    name: plain(name),
    added: isNew ? 'with this message' : 'earlier',
  });
  const newest = elsewhere.slice(-MAX_EARLIER_FILES).map(plain).join(', ');
  return [
    ...(newest ? [fenceTaggedBlock(ATTACHED_FILE_TAG, ONLY_IN_THE_WORKSPACE, { name: newest, added: 'for the workspace' })] : []),
    ...leftOut.map((name) => fenceTaggedBlock(ATTACHED_FILE_TAG, NO_LONGER_INCLUDED, attributes(name, false))),
    ...shown.map((file) => fenceTaggedBlock(ATTACHED_FILE_TAG, file.text, attributes(file.name, file.isNew))),
  ];
}

/** Such a block can only come from `fenceFiles`: everywhere else the tag is escaped. */
export function hasAttachedFiles(prompt: string): boolean {
  return prompt.includes(`<${ATTACHED_FILE_TAG} `);
}
