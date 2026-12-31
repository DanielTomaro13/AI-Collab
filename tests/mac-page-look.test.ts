import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sheet, TOKENS } from '../src/server/connections/mac-page-frame.js';
import { KNOWN_SERVICES } from '../src/shared/known-services.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import * as views from '../src/server/connections/mac-page-views.js';

describe('the look of the page on the Mac', () => {
  const flat = (css: string): string => css.replace(/\s+/g, ' ');

  it('has the colours and shapes of the app', () => {
    const app = flat(fs.readFileSync('src/web/styles/app.css', 'utf8'));
    const lines = flat(TOKENS).split(';').map((line) => line.trim()).filter(Boolean);
    expect(lines.length).toBeGreaterThan(30);
    expect(lines.filter((line) => !app.includes(`${line};`))).toEqual([]);
  });

  it('uses no colour that it does not have', () => {
    const page = String(sheet({ title: '', body: views.connectedSheet('', { name: '', agents: [] } as unknown as ConnectionRecord, false).body }));
    const used = [...page.matchAll(/var\((--[\w-]+)\)/g)].map(([, name]) => name);
    expect([...new Set(used)].filter((name) => !TOKENS.includes(`${name}:`))).toEqual([]);
  });
});

describe('the words of the page on the Mac', () => {
  /** What only builders know. The two lines that name them on purpose, and words of the services' own pages, are left out. */
  const JARGON = /\b(?:MCP|OAuth|tokens?|scopes?|schema|gateway|passkey|digest|endpoint|JSON|stdio|transport|servers?)\b/i;
  const files = [
    ...fs.readdirSync('src/server/connections').filter((name) => name.startsWith('mac-page') && name.includes('views')).map((name) => `src/server/connections/${name}`),
    'src/server/linked/mac-page-ai-views.ts',
    'src/server/machines/mac-page-workspace-views.ts',
  ];

  it('are plain', () => {
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const shown = [...text.matchAll(/>([^<>`{}$]*[a-z][^<>`{}$]*)</g), ...text.matchAll(/(?:hint|label): '([^']+)'/g)].map(([, words]) => words!);
      const allowed = ['Other apps call these MCP servers. Connect only what you trust: your agents read what it says.', 'Other apps call these connectors, MCP servers or plugins.',
        'The company has a page about prices. It names one for input and one for output, each for a million tokens. Enter 0 if it is free.',
        'LM Studio needs one more step: open “Developer” in it and switch on “Start server”.'];
      expect(shown.length).toBeGreaterThan(5);
      expect(shown.filter((words) => JARGON.test(words) && !allowed.includes(words))).toEqual([]);
    }
  });

  it('name every service with one sentence', () => {
    const page = String(views.chooseSheet('/x', [], null).body);
    for (const { name, about, seen } of KNOWN_SERVICES) {
      const row = page.split('<li>').find((part) => part.includes(`class="name">${name} `))!;
      expect(row).toContain(about.replaceAll("'", '&#39;'));
      expect(row.includes('Not tried yet by us.')).toBe(seen !== 'answers');
    }
  });
});
