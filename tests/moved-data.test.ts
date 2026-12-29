import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { AttachmentInfo, RunRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const LEASE = '# Lease\nRent: 900';
const folders: string[] = [];

afterEach(async () => {
  await closeAll();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function newPlace(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-moved-')));
  folders.push(folder);
  return folder;
}

const attachmentsOf = (root: string) => path.join(root, 'app/data/attachments');

/** A question with a picture and a text file, whose answer failed. */
async function askWithFiles(e: Engine): Promise<RunRecord> {
  e.h.fail = () => true;
  const file = (filename: string, mimeType: string, content: Buffer) => ({
    filename, mimeType, sizeBytes: content.length, dataBase64: content.toString('base64'),
  });
  const { body } = await e.api<{ run: RunRecord }>(`/api/threads/${e.thread().id}/runs`, 'POST', {
    content: 'What does it say?',
    mode: 'parallel',
    selectedAgents: ['claude'],
    attachments: [file('house.png', 'image/png', PNG), file('lease.md', 'text/plain', Buffer.from(LEASE))],
  });
  return e.finish(body.run.id);
}

async function filesOf(e: Engine, threadId: string): Promise<Record<string, Buffer>> {
  const { body } = await e.api<{ attachments: AttachmentInfo[] }>(`/api/threads/${threadId}`);
  const files: Record<string, Buffer> = {};
  for (const { id, filename } of body.attachments) {
    const res = await fetch(`${e.server.baseUrl}/api/attachments/${id}`);
    expect(res.status, filename).toBe(200);
    files[filename] = Buffer.from(await res.arrayBuffer());
  }
  return files;
}

/** Everything that reads a picture or file finds it in the folder where it is now. */
async function expectFilesWork(e: Engine, { id, threadId }: RunRecord): Promise<void> {
  expect(await filesOf(e, threadId)).toEqual({ 'house.png': PNG, 'lease.md': Buffer.from(LEASE) });

  const again = await e.api<{ run: RunRecord }>(`/api/runs/${id}/again`, 'POST', {});
  expect(again.status).toBe(202);
  await e.finish(again.body.run.id);
  const { prompt, req } = e.of('direct')[0]!;
  expect(prompt).toContain(LEASE);
  expect(fs.readFileSync(req.attachments![0]!.storagePath)).toEqual(PNG);

  expect((await e.api(`/api/threads/${threadId}`, 'DELETE')).status).toBe(200);
  expect(fs.readdirSync(attachmentsOf(e.root))).toEqual([]);
}

function runScript(name: string, root: string, args: string[]) {
  return promisify(execFile)(process.execPath, ['--import', 'tsx', `scripts/${name}.ts`, ...args], {
    env: { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, PORT: '0', AI_COLLAB_DATA_DIR: path.join(root, 'app/data') },
  });
}

describe('pictures and added files', () => {
  it('are there after the folder of the app was moved', async () => {
    const before = await bootEngine();
    const run = await askWithFiles(before);
    await before.close();

    const root = newPlace();
    fs.renameSync(path.join(before.root, 'app'), path.join(root, 'app'));
    const after = await bootEngine({ root });
    await expectFilesWork(after, run);
  });

  it('are there after a copy was restored on another Mac, and the first one keeps its own', async () => {
    const first = await bootEngine();
    const run = await askWithFiles(first);
    const root = newPlace();
    const copy = path.join(root, 'copy.db');
    await runScript('backup-db', first.root, ['--out', copy]);
    fs.cpSync(attachmentsOf(first.root), attachmentsOf(root), { recursive: true });

    await runScript('restore-db', root, ['--from', copy, '--yes']);
    const second = await bootEngine({ root });
    await expectFilesWork(second, run);
    expect(Object.keys(await filesOf(first, run.threadId))).toHaveLength(2);
  });

  it('are there when they were copied to the other Mac before the conversations', async () => {
    const first = await bootEngine();
    const run = await askWithFiles(first);
    const root = newPlace();
    const copy = path.join(root, 'copy.db');
    await runScript('backup-db', first.root, ['--out', copy]);
    for (const name of fs.readdirSync(attachmentsOf(first.root))) fs.utimesSync(path.join(attachmentsOf(first.root), name), 1, 1);
    fs.cpSync(attachmentsOf(first.root), attachmentsOf(root), { recursive: true, preserveTimestamps: true });

    // The app runs there once, and knows nothing of these files yet.
    await (await bootEngine({ root })).close();
    await runScript('restore-db', root, ['--from', copy, '--yes']);
    await expectFilesWork(await bootEngine({ root }), run);
  });
});
