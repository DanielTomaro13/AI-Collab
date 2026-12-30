import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { permitsOf } from '../src/server/linked/permit.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY } from './linked-harness.js';

const FROM = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.[^'"]+)['"]/g;
const inRepo = (file: string): string => path.relative(process.cwd(), file);

/** Every file that a program loads, with those that these load. */
function loadedBy(start: string): Set<string> {
  const [found, open] = [new Set<string>(), [path.resolve(start)]];
  for (let file = open.pop(); file; file = open.pop()) {
    if (found.has(inRepo(file))) continue;
    found.add(inRepo(file));
    for (const [, to] of fs.readFileSync(file, 'utf8').matchAll(FROM)) {
      const wish = path.resolve(path.dirname(file), to!);
      const real = [wish.replace(/\.js$/, '.ts'), wish.replace(/\.js$/, '.tsx'), wish, `${wish}.ts`, `${wish}.tsx`].find((one) => /\.tsx?$/.test(one) && fs.existsSync(one));
      if (real) open.push(real);
    }
  }
  return found;
}
const sources = fs.globSync('{src,scripts,bin}/**/*.{ts,tsx}').map((file) => [file, fs.readFileSync(file, 'utf8')] as const);
const whoSays = (words: RegExp): string[] => sources.filter(([, text]) => words.test(text)).map(([file]) => file).sort();

describe('linking, changing and removing an AI', () => {
  it('is in no program but the page on the Mac', () => {
    const app = loadedBy('src/server/index.ts');
    expect(app.size).toBeGreaterThan(100);
    expect(app).toContain('src/server/linked/permit.ts');
    for (const file of ['src/server/linked/widen.ts', 'src/server/linked/mac-page-ais.ts', 'src/server/connections/mac-page.ts']) expect(app).not.toContain(file);
    for (const start of ['src/web/main.tsx', 'bin/ai-collab.ts']) expect([...loadedBy(start)].filter((file) => file.startsWith('src/server/linked/'))).toEqual([]);
    expect(whoSays(/['"][^'"]*\/widen\.js['"]/)).toEqual(['src/server/linked/mac-page-ais.ts']);
  });

  it('is the only thing that writes an address, a key or a new row', () => {
    expect(whoSays(/permits\.(?:write|remove)\(|permitsOf\([^)]*\)\.(?:write|remove)\(/)).toEqual(['src/server/linked/mac-page-ais.ts']);
    expect(whoSays(/(?:INSERT INTO|DELETE FROM) linked_ais/)).toEqual(['scripts/restored-ais.ts', 'src/server/linked/widen.ts']);
  });
});

describe('what a phone is told about linked AIs', () => {
  afterEach(closeAll);

  it('has no address, no port and no key in it', async () => {
    const app = await bootEngine({ linked: [STUDY, GARAGE, CLOUD] });
    const key = 'made-up-key-of-a-company';
    for (const { id, address, place } of [STUDY, GARAGE, CLOUD]) {
      permitsOf(app.server.config.dataDir).write(id!, { address: address!, place: place!, ...(place === 'company' ? { key } : {}) });
    }
    const said = await Promise.all(
      ['/api/providers/health', '/api/providers', '/api/health', '/api/settings', '/api/usage', '/api/workload'].map(async (at) => JSON.stringify((await app.api(at)).body)),
    );
    expect(said[0]).toContain('Study');
    for (const text of said) {
      for (const secret of [key, '11434', '8080', '127.0.0.1:', 'http://mini', 'https://api.example.com', '/v1']) expect(text).not.toContain(secret);
    }
  });
});
