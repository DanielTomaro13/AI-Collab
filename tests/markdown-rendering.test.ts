// @ts-expect-error -- @types/jsdom is not installed; jsdom is used directly in Node tests
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, document: globals.document };
let dom: { window: Window & typeof globalThis };
let render: (md: string) => string;

beforeAll(async () => {
  // The window must exist before the module is loaded: DOMPurify binds to it on import.
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  globals.window = dom.window;
  globals.document = dom.window.document;
  render = (await import('../src/web/lib/markdown.js')).renderSafeMarkdown;
});

afterAll(() => {
  Object.assign(globals, saved);
});

const LINK = 'target="_blank" rel="noopener noreferrer nofollow"';

/** Answers as agents write them, and the HTML the styles and the card buttons rely on. */
const LOOKS: Array<[name: string, md: string, html: string]> = [
  [
    'a table with code and a link',
    '| Name | Use |\n|---|:-:|\n| `a` | **b** |\n| [x](https://a.example) | <br> |\n\nAfter',
    '<div class="table-scroll-wrap"><table><thead><tr><th>Name</th><th>Use</th></tr></thead><tbody>' +
      `<tr><td><code>a</code></td><td><strong>b</strong></td></tr><tr><td><a href="https://a.example" ${LINK}>x</a></td><td><br></td></tr>` +
      '</tbody></table></div>\n<p>After</p>\n',
  ],
  [
    'a code block with a language',
    '```TS\nconst a = "<b>&";\n```',
    '<div class="code-block-wrap"><pre><code class="language-ts">const a = "&lt;b&gt;&amp;";</code></pre></div>\n',
  ],
  [
    'a code block that is still being written',
    'Run:\n```sh\nnpm test',
    '<p>Run:</p>\n<div class="code-block-wrap"><pre><code class="language-sh">npm test</code></pre></div>\n',
  ],
  [
    'code without blank lines at the end',
    '```\nnpm test\n\n```\n\n    npm start\nend',
    '<div class="code-block-wrap"><pre><code>npm test</code></pre></div>\n<div class="code-block-wrap"><pre><code>npm start</code></pre></div>\n<p>end</p>\n',
  ],
  [
    'tabs inside code in a list',
    '1. Do\n   ```make\n   all:\n   \tbuild\n   ```\n2. Then `x`',
    '<ol>\n<li>Do<div class="code-block-wrap"><pre><code class="language-make">all:\n\tbuild</code></pre></div>\n</li>\n<li>Then <code>x</code></li>\n</ol>\n',
  ],
  [
    'nested lists and line breaks',
    '- a\n- b\n  - c\n\nOne\nTwo',
    '<ul>\n<li>a</li>\n<li>b<ul>\n<li>c</li>\n</ul>\n</li>\n</ul>\n<p>One<br>Two</p>\n',
  ],
  [
    'links in every form',
    '[a](https://a.example/?x=1&y=2 "T") https://b.example/c_(d). <https://e.example> me@f.example',
    `<p><a href="https://a.example/?x=1&amp;y=2" title="T" ${LINK}>a</a> <a href="https://b.example/c_(d)" ${LINK}>https://b.example/c_(d)</a>. ` +
      `<a href="https://e.example" ${LINK}>https://e.example</a> <a href="mailto:me@f.example" ${LINK}>me@f.example</a></p>\n`,
  ],
  [
    'a picture, shown as a link',
    '![Chart](https://a.example/c.png)',
    `<p><a href="https://a.example/c.png" ${LINK}>[Image: Chart]</a></p>\n`,
  ],
  [
    'headings, quotes and emphasis',
    '## Plan\n> *a* ~~b~~\n\n---\nsnake_case_name',
    '<h2>Plan</h2>\n<blockquote>\n<p><em>a</em> <del>b</del></p>\n</blockquote>\n<hr>\n<p>snake_case_name</p>\n',
  ],
];

const UNWANTED = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<svg onload=alert(1)><script>alert(1)</script></svg>',
  '<iframe src="https://a.example"></iframe><object data=x></object><embed src=x>',
  '<form action="https://a.example"><input name=q><button>go</button></form>',
  '<div style="position:fixed" onclick="alert(1)">x</div><style>*{display:none}</style>',
  '<a href="javascript:alert(1)" onclick="alert(1)">x</a>',
  '<a href="https://a.example" target="_self" rel="opener" ping="https://b.example">x</a>',
  '[x](javascript:alert(1)) [x](JaVaScRiPt:alert(1)) [x](&#106;avascript:alert(1)) [x](data:text/html,x)',
  '[x](/api/threads) [x](//a.example) [x](file:///x) <javascript:alert(1)>',
  '[x]: javascript:alert(1) "\'><img src=x onerror=alert(1)>"\n\n[x]',
  '[x](https://a.example "\\" onmouseover=alert(1) x=\\"")',
  '![x" onerror="alert(1)](https://a.example/a.png) ![x](javascript:alert(1))',
  '```"><img src=x onerror=alert(1)>\nx\n```',
  '| <img src=x onerror=alert(1)> | <script>1</script> |\n|---|---|\n| [x](javascript:1) | ![y](data:x) |',
  '- [x] <input type=checkbox onclick=alert(1)>',
  '<dialog open class="sheet-dialog">x</dialog>',
  '<?php echo 1 ?><img src=x onerror=alert(1)>',
  '<!--><img src=x onerror=alert(1)>-->',
  '~~<script>~~alert(1)</script>',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
];

const ALLOWED_ATTRIBUTES = new Set(['href', 'title', 'target', 'rel', 'class']);
const NEVER = 'script,img,svg,math,iframe,object,embed,form,input,button,dialog,style,link,meta,base,video,audio';

describe('how answers are shown', () => {
  it.each(LOOKS)('keeps the look of %s', (_name, md, html) => {
    expect(render(md)).toBe(html);
  });

  it.each(UNWANTED)('leaves only harmless HTML of %s', (md) => {
    const box = dom.window.document.createElement('div');
    box.innerHTML = render(`${md}\n\n${md} text`);

    expect([...box.querySelectorAll(NEVER)].map((el) => el.outerHTML)).toEqual([]);
    for (const el of box.querySelectorAll('*')) {
      expect(el.getAttributeNames().filter((name) => !ALLOWED_ATTRIBUTES.has(name))).toEqual([]);
      const href = el.getAttribute('href');
      if (href === null) continue;
      expect(href).toMatch(/^(https?:|mailto:)/);
      expect(el.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(el.getAttribute('target')).toBe('_blank');
    }
  });

  it('shows the plain text of an answer that is nested too deep', () => {
    expect(render(`${'>'.repeat(30_000)} <b>end`)).toMatch(/^<pre>&gt;.*&lt;b&gt;end<\/pre>$/);
  });

  it('stays quick when a long answer has many opened and never closed marks', () => {
    const started = performance.now();
    render('*a '.repeat(6000));
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
