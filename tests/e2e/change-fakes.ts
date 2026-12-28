import type { Page, Route } from '@playwright/test';
import { countLines, digestOf, hasHidden, rowsOf } from '../../src/server/changes/lines.js';
import {
  CHANGE_LIMITS,
  type ChangedFile,
  type ChangeSet,
  type FileProblem,
  type FileRef,
  type LookAtChange,
} from '../../src/shared/changes.js';
import { RUN_ID, THREAD_ID, finishedTeamConversation, type FakeConversation } from './fakes.js';

export interface FakeFile extends Partial<Omit<ChangedFile, 'kind' | 'digest' | 'added' | 'removed'>> {
  path: string;
  /** Null when there is no such file. */
  before: string | null;
  after: string | null;
}

const lines = (count: number, make: (n: number) => string) =>
  Array.from({ length: count }, (_, i) => `${make(i + 1)}\n`).join('');

export function fakeFile({ path, before, after, ...rest }: FakeFile): ChangedFile {
  return {
    path,
    kind: before === null ? 'new' : after === null ? 'deleted' : 'changed',
    movedWith: null,
    ...countLines(before, after),
    digest: digestOf(path, before, after),
    seen: false,
    leftOut: false,
    state: 'ok',
    problem: null,
    marks: hasHidden(after ?? '') ? ['hidden_characters'] : [],
    by: [{ agent: 'claude', about: '', messageId: 'm-claude' }],
    checkedBy: [],
    findings: [],
    ...rest,
  };
}

/** The part of the server that keeps suggested changes. It remembers what the owner did. */
export class FakeChanges {
  sets: ChangeSet[];
  readonly applied: FileRef[][] = [];
  readonly looks: LookAtChange[] = [];
  /** Answers the next apply or undo with these files in the way. */
  inTheWay: FileProblem[] | null = null;
  /** Somebody on the Mac changes this file at the moment when that is asked. */
  meanwhile: FakeFile | null = null;
  private texts = new Map<string, FakeFile>();

  constructor(files: FakeFile[], overrides: Partial<ChangeSet> = {}) {
    this.sets = [
      {
        id: 'set-1',
        number: 1,
        runId: RUN_ID,
        folder: 'shop',
        status: 'open',
        blocked: null,
        canUndo: false,
        note: null,
        notCopied: { files: [], counts: {} },
        files: files.map(fakeFile),
        createdAt: Date.now(),
        decidedAt: null,
        ...overrides,
      },
    ];
    for (const file of files) this.texts.set(file.path, file);
  }

  /** An agent, or somebody on the Mac, has changed a file meanwhile. */
  replace(file: FakeFile): void {
    this.texts.set(file.path, file);
    this.sets = this.sets.map((set) => ({
      ...set,
      files: set.files.map((old) => (old.path === file.path && set.status === 'open' ? fakeFile(file) : old)),
    }));
  }

  update(id: string, patch: Partial<ChangeSet>): void {
    this.sets = this.sets.map((set) => (set.id === id ? { ...set, ...patch } : set));
  }

  conversation(base: FakeConversation = finishedTeamConversation()): FakeConversation {
    const read = () => this.sets;
    return {
      ...base,
      get changeSets() {
        return read();
      },
    };
  }

  async serve(page: Page): Promise<void> {
    await page.route(`**/api/threads/${THREAD_ID}/changes`, (route) => this.answer(route));
    await page.route('**/api/changes/**', (route) => this.handle(route));
  }

  private answer = (route: Route) => route.fulfill({ json: { changeSets: this.sets } });

  private refuse(route: Route, status: number, code: string, message: string, files?: FileProblem[]) {
    return route.fulfill({ status, json: { error: { code, message, requestId: 'fake', files } } });
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const [id = '', what] = url.pathname.split('/').slice(3);
    const set = this.sets.find((s) => s.id === id);
    if (!set) return this.refuse(route, 404, 'NOT_FOUND', 'These changes are not there any more.');

    if (request.method() === 'DELETE') {
      this.sets = this.sets.filter((s) => s !== set);
      return this.answer(route);
    }
    if (what === 'file' && request.method() === 'GET') {
      const path = url.searchParams.get('path') ?? '';
      const { before, after } = this.texts.get(path)!;
      const page = rowsOf(before, after, Number(url.searchParams.get('from')), CHANGE_LIMITS.rows);
      return route.fulfill({ json: { digest: digestOf(path, before, after), ...page } });
    }
    if (what === 'file') {
      const look = request.postDataJSON() as LookAtChange;
      const file = set.files.find((f) => f.path === look.path);
      if (file?.digest !== look.digest) {
        return this.refuse(route, 409, 'CHANGES_OUTDATED', 'The file has changed.', [
          { path: look.path, why: 'not_seen' },
        ]);
      }
      this.looks.push(look);
      this.update(id, {
        files: set.files.map((f) => (f === file ? { ...f, seen: true, leftOut: !look.keep } : f)),
      });
      return route.fulfill({ json: { changeSet: this.sets.find((s) => s.id === id) } });
    }
    if (this.inTheWay && (what === 'apply' || what === 'undo')) {
      const files = this.inTheWay;
      this.inTheWay = null;
      if (this.meanwhile) this.replace(this.meanwhile);
      return this.refuse(route, 409, 'CHANGES_OUTDATED', 'Some files are in the way.', files);
    }
    if (what === 'apply') {
      const { files } = request.postDataJSON() as { files: FileRef[] };
      this.applied.push(files);
      const chosen = set.files.filter((f) => files.some((ref) => ref.path === f.path && ref.digest === f.digest));
      const rest = set.files.filter((f) => !chosen.includes(f));
      const done = { ...set, files: chosen, status: 'applied' as const, canUndo: true, decidedAt: Date.now() };
      const left = { ...set, id: `${id}-rest`, number: set.number + 1, files: rest };
      this.sets = this.sets.flatMap((s) => (s !== set ? [s] : rest.some((f) => !f.leftOut) ? [done, left] : [done]));
      return this.answer(route);
    }
    if (what === 'undo') this.update(id, { status: 'undone', canUndo: false, decidedAt: Date.now() });
    if (what === 'recover') this.update(id, { note: { what: 'put_back', files: [] }, status: 'open', blocked: null });
    return this.answer(route);
  }
}

// ---------------------------------------------------------------------------
// Files to look at
// ---------------------------------------------------------------------------

export const CART: FakeFile = {
  path: 'src/cart.js',
  before: [
    "import { round } from './money.js';",
    '',
    'const TAX = 0.19;',
    '',
    '/** What the customer pays. */',
    'export function total(sum, discount) {',
    '  const tax = sum * TAX;',
    '  return round(sum + tax - discount);',
    '}',
    '',
  ].join('\n'),
  after: [
    "import { round } from './money.js';",
    '',
    'const TAX = 0.19;',
    '',
    '/** What the customer pays. */',
    'export function total(sum, discount) {',
    '  const price = sum - discount;',
    '  const tax = price * TAX;',
    '  return round(price + tax);',
    '}',
    '',
  ].join('\n'),
  by: [{ agent: 'grok', about: 'Takes the discount off before tax.', messageId: 'm-grok' }],
  checkedBy: ['codex'],
};

/** Thirty files of every kind, the way a team leaves them. */
export function thirtyFiles(): FakeFile[] {
  const agents = ['claude', 'grok', 'codex'] as const;
  const plain = Array.from({ length: 23 }, (_, i): FakeFile => {
    const before = lines(30 + i, (n) => `  row(${n}, 'old text of part ${n}');`);
    return {
      path: `src/pages/page-${String(i + 1).padStart(2, '0')}.js`,
      before,
      after: before.replaceAll('old text of part 7', 'new text of part 7').replace("row(20, 'old", "row(20, 'better"),
      by: [
        {
          agent: agents[i % 7 === 0 ? 2 : i % 3 === 0 ? 1 : 0]!,
          about: 'Shows the price with the discount.',
          messageId: 'm-1',
        },
      ],
    };
  });
  return [
    CART,
    ...plain,
    {
      path: 'package.json',
      before: '{\n  "scripts": {\n    "test": "vitest"\n  }\n}\n',
      after: '{\n  "scripts": {\n    "test": "vitest",\n    "build": "vite build"\n  }\n}\n',
      marks: ['starts_programs'],
      by: [{ agent: 'claude', about: 'Adds a command that builds the shop.', messageId: 'm-claude' }],
    },
    {
      path: 'src/tax.js',
      before: 'export const tax = 0.16;\n',
      after: 'export const tax = 0.19;\n',
      findings: [{ agent: 'grok', problem: 'Tax is taken twice.', state: 'changed', solvedBy: null }],
    },
    { path: 'src/discount.js', before: null, after: lines(12, (n) => `export const step${n} = ${n * 5};`) },
    { path: 'src/old-prices.js', before: lines(9, (n) => `export const old${n} = ${n};`), after: null },
    { path: 'a.js', before: 'export const a = 1;\n', after: null, movedWith: 'lib/a.js' },
    { path: 'lib/a.js', before: null, after: 'export const a = 1;\n', movedWith: 'a.js' },
  ];
}

export const LONG: FakeFile = {
  path: 'data/prices.csv',
  before: lines(3000, (n) => `${n};Article ${n};${(n * 1.19).toFixed(2)}`),
  after: lines(3000, (n) => `${n};Article ${n};${(n * 1.07).toFixed(2)}`),
};

export const WIDE: FakeFile = {
  path: 'public/very/long/folder/names/that/go/on/and/on/shop.min.js',
  before: `var a=1;${'function f(){return 1}'.repeat(300)}\nvar end = 1;\n`,
  after: `var a=2;${'function f(){return 1}'.repeat(300)}\nvar end = ${'x'.repeat(400)};\n`,
};

export const HEBREW: FakeFile = {
  path: 'texts/שלום.txt',
  before: 'ברוכים הבאים לחנות שלנו\nהמחיר הוא 10 שקלים.\n',
  after: 'ברוכים הבאים לחנות החדשה שלנו\nהמחיר הוא 12 שקלים.\n',
};

export const HIDDEN: FakeFile = {
  path: 'src/access.js',
  before: "if (role === 'user') open();\n",
  after: "if (role === 'user\u202E \u2066// only admins\u2069 \u2066') open();\nconst a\u200B = 1;\n",
};
