// @ts-ignore -- @types/jsdom is not installed; only its XML parser is used here
import { JSDOM } from 'jsdom';

export const DRAWING_PROMPTS = [
  { id: 'pelican-bicycle', prompt: 'Generate an SVG of a pelican riding a bicycle' },
  { id: 'hedgehog-kite', prompt: 'Generate an SVG of a hedgehog flying a kite' },
  { id: 'octopus-piano', prompt: 'Generate an SVG of an octopus playing a grand piano' },
] as const;

export const MIN_SHAPES = 8;
export const DRAWING_CHECK_NOTE =
  'Automatic checks say only whether the file is a valid, self-contained SVG. They do not judge the drawing: compare the pictures yourself.';

export interface SvgCheck {
  valid: boolean;
  /** Safe to show as an image: parsed cleanly and holds nothing active or external. */
  renderable: boolean;
  shapes: number;
  problems: string[];
}

const SHAPE_TAGS = new Set([
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'use',
]);
const DEFINITION_TAGS = new Set(['defs', 'clippath', 'mask', 'symbol', 'marker', 'pattern']);
const ACTIVE_TAGS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'handler']);
const REFERENCE_ATTRIBUTES = new Set(['href', 'src', 'data', 'action', 'to', 'from', 'values', 'by']);
const LOCAL_REFERENCE_RE = /^(#|data:image\/(png|jpeg|gif|webp);base64,)/i;

/** Finds complete `<svg>…</svg>` blocks, keeping nested ones inside their parent. */
export function findSvgBlocks(text: string): string[] {
  const blocks: string[] = [];
  const tagRe = /<svg\b[^>]*?(\/?)>|<\/svg\s*>/gi;
  let depth = 0;
  let start = -1;
  for (const match of text.matchAll(tagRe)) {
    if (match[0].startsWith('</')) {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0) blocks.push(text.slice(start, match.index + match[0].length));
    } else if (match[1] !== '/') {
      if (depth === 0) start = match.index;
      depth += 1;
    }
  }
  return blocks;
}

/** The longest block is the drawing; shorter ones are usually fragments quoted in the explanation. */
export function extractSvg(reply: string): string | null {
  return findSvgBlocks(reply).reduce<string | null>(
    (best, block) => (best === null || block.length >= best.length ? block : best),
    null,
  );
}

function positiveLength(value: string | null): boolean {
  const match = value === null ? null : /^\s*(\d*\.?\d+)(px|pt|mm|cm|in|em|rem)?\s*$/.exec(value);
  return match !== null && Number(match[1]) > 0;
}

function hasUsableSize(root: Element): boolean {
  const box = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0) return true;
  return positiveLength(root.getAttribute('width')) && positiveLength(root.getAttribute('height'));
}

function externalCssReference(css: string): boolean {
  if (/@import|\\/i.test(css)) return true;
  return [...css.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)].some((m) => !LOCAL_REFERENCE_RE.test(m[2]!.trim()));
}

export function checkSvg(svg: string): SvgCheck {
  const fail = (problem: string): SvgCheck => ({ valid: false, renderable: false, shapes: 0, problems: [problem] });
  if (/<!DOCTYPE|<!ENTITY/i.test(svg)) return fail('contains a DOCTYPE or entity declaration');

  const { DOMParser } = new JSDOM('').window;
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml') as Document;
  const root = doc.documentElement;
  if (doc.getElementsByTagName('parsererror').length > 0 || root.nodeName === 'parsererror') {
    return fail('is not well-formed XML');
  }
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') {
    return fail('has no SVG namespace, so browsers will not draw it as an image');
  }

  const active = new Set<string>();
  const external = new Set<string>();
  let shapes = 0;
  const visit = (element: Element, insideDefinitions: boolean): void => {
    const tag = element.localName.toLowerCase();
    if (ACTIVE_TAGS.has(tag)) active.add(`<${tag}>`);
    if (SHAPE_TAGS.has(tag) && !insideDefinitions) shapes += 1;
    if (tag === 'style' && externalCssReference(element.textContent ?? '')) external.add('<style>');
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.localName.toLowerCase();
      const value = attribute.value.trim();
      if (attribute.name.startsWith('xmlns')) continue;
      if (/^on/.test(name)) active.add(`${name} attribute`);
      if (/^\s*(javascript|vbscript|data:text)/i.test(value)) active.add(`${name} link`);
      else if ((name === 'href' || name === 'src') && !LOCAL_REFERENCE_RE.test(value)) external.add(`${name} attribute`);
      else if (REFERENCE_ATTRIBUTES.has(name) && /^(https?:)?\/\//i.test(value)) external.add(`${name} attribute`);
      else if (/url\(/i.test(value) && externalCssReference(value)) external.add(`${name} attribute`);
    }
    for (const child of Array.from(element.children)) {
      visit(child, insideDefinitions || DEFINITION_TAGS.has(tag));
    }
  };
  visit(root, false);
  for (const node of Array.from(doc.childNodes)) {
    if (node.nodeType === 7) external.add('processing instruction');
  }

  const problems: string[] = [];
  if (!hasUsableSize(root)) problems.push('has neither a viewBox nor a width and height');
  if (shapes < MIN_SHAPES) problems.push(`draws only ${shapes} shapes (at least ${MIN_SHAPES} expected)`);
  if (active.size > 0) problems.push(`contains active content: ${[...active].join(', ')}`);
  if (external.size > 0) problems.push(`refers to something outside the file: ${[...external].join(', ')}`);
  return {
    valid: problems.length === 0,
    renderable: active.size === 0 && external.size === 0,
    shapes,
    problems,
  };
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface DrawingEntry {
  row: string;
  taskId: string;
  prompt: string;
  repeat: number;
  svg: string | null;
  /** Shown under the picture, for example "Valid SVG, 41 shapes". */
  note: string;
  renderable: boolean;
}

/**
 * One self-contained page. Drawings are embedded as `<img>` data URIs, where
 * browsers never run scripts or load other files, and the page forbids both.
 */
export function buildContactSheet(entries: readonly DrawingEntry[], subtitle: string): string {
  const rows = [...new Set(entries.map((entry) => entry.row))];
  const columns = [...new Map(entries.map((e) => [`${e.taskId}#${e.repeat}`, e])).values()].sort(
    (a, b) => a.repeat - b.repeat,
  );
  const cell = (row: string, column: DrawingEntry): string => {
    const entry = entries.find(
      (e) => e.row === row && e.taskId === column.taskId && e.repeat === column.repeat,
    );
    if (!entry) return '<td class="none">Not run</td>';
    const picture =
      entry.svg !== null && entry.renderable
        ? `<img alt="${escapeHtml(`${column.taskId} by ${row}`)}" src="data:image/svg+xml;base64,${Buffer.from(entry.svg, 'utf8').toString('base64')}">`
        : '<div class="none">No picture</div>';
    return `<td>${picture}<p>${escapeHtml(entry.note)}</p></td>`;
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI-Collab drawing comparison</title>
<style>
:root { color-scheme: light dark; }
body { margin: 2rem 1rem; font: 16px/1.5 system-ui, sans-serif; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; }
th, td { padding: 0.75rem; border: 1px solid #8886; text-align: left; vertical-align: top; }
tbody th { white-space: nowrap; }
img, div.none { display: block; width: 320px; height: 320px; object-fit: contain; background: #fff; color: #555; }
div.none { display: grid; place-items: center; }
td p { max-width: 320px; margin: 0.5rem 0 0; font-size: 0.875rem; }
</style>
</head>
<body>
<h1>Drawing comparison</h1>
<p>${escapeHtml(subtitle)}</p>
<p><strong>${escapeHtml(DRAWING_CHECK_NOTE)}</strong></p>
<div class="scroll">
<table>
<thead><tr><th>Entry</th>${columns
    .map((c) => `<th>${escapeHtml(c.prompt)}${c.repeat > 1 ? ` (run ${c.repeat})` : ''}</th>`)
    .join('')}</tr></thead>
<tbody>
${rows.map((row) => `<tr><th>${escapeHtml(row)}</th>${columns.map((c) => cell(row, c)).join('')}</tr>`).join('\n')}
</tbody>
</table>
</div>
</body>
</html>
`;
}
