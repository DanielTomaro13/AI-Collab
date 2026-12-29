import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { saveAttachments } from '../src/server/attachments.js';
import { TurnRecorder } from '../src/server/orchestrator/turn-sources.js';
import { withPlainName } from '../src/web/lib/text-files.js';

/** Characters that turn the text after them around would also turn the words of the app around. */
const TURNED = 'invoice\u202Efdp.txt';

it('a file that is added loses what turns its name around, and nothing else', () => {
  const file = withPlainName(new File(['hello'], TURNED, { type: 'text/plain' }));
  expect(file).toMatchObject({ name: 'invoice_fdp.txt', type: 'text/plain', size: 5 });
  const hebrew = new File(['x'], '\u05d7\u05d5\u05d6\u05d4 \u200f(2).pdf');
  expect(withPlainName(hebrew)).toBe(hebrew);
});

it('so does a file that comes from another program', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-names-'));
  const file = { filename: `../${TURNED}`, mimeType: 'text/plain' as const, sizeBytes: 5, dataBase64: 'aGVsbG8=' };
  const { attachments } = saveAttachments(dir, [file], { secretGuardMode: 'redact', maxTextBytes: 1000 });
  fs.rmSync(dir, { recursive: true });
  expect(attachments.map((a) => a.filename)).toEqual(['.._invoice_fdp.txt']);
});

it('what an agent says it did cannot turn the line around that tells of it', () => {
  const recorder = new TurnRecorder({ secretGuardMode: 'redact', projectDir: null });
  expect(recorder.addActivity({ kind: 'change_file', detail: 'a\u202Egnp.js', outcome: 'failed' })?.detail).toBe('agnp.js');
  expect(recorder.addCitation({ url: 'https://example.com/', title: '\u2066Prices\u2069' })?.title).toBe('Prices');
});
