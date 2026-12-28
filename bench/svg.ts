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
  /** Safe to show as an image: parsed cleanly and holds only SVG, with nothing active or external. */
  renderable: boolean;
  shapes: number;
  problems: string[];
}

const SHAPE_TAGS = new Set([
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'use',
]);
const DEFINITION_TAGS = new Set(['defs', 'clippath', 'mask', 'symbol', 'marker', 'pattern']);
const ACTIVE_TAGS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'handler']);
const ANIMATION_TAGS = new Set(['animate', 'set', 'animatetransform', 'animatemotion', 'animatecolor']);
/** Plain text that no viewer reads as an address or a style. */
const TEXT_ATTRIBUTE_RE = /^(aria-.*|data-.*|id|class|role|lang|requiredfeatures|requiredextensions)$/;
const LOCAL_REFERENCE_RE = /^(#|data:image\/(png|jpeg|gif|webp);base64,)/i;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const MAX_BLOCKS_PARSED = 20;

/** Finds the matching `</svg>` for each opening tag on its own, passing over the comments in between. */
export function findSvgBlocks(text: string): string[] {
  const tokenRe = /<!--[\s\S]*?(?:-->|$)|<svg\b[^>]*?(\/?)>|<\/svg\s*>/gi;
  const blocks: string[] = [];
  for (const opening of text.matchAll(/<svg\b[^>]*>/gi)) {
    if (opening[0].endsWith('/>')) continue;
    let depth = 0;
    tokenRe.lastIndex = opening.index;
    for (let token = tokenRe.exec(text); token; token = tokenRe.exec(text)) {
      if (token[0].startsWith('<!--') || token[1] === '/') continue;
      depth += token[0].startsWith('</') ? -1 : 1;
      if (depth === 0) {
        blocks.push(text.slice(opening.index, tokenRe.lastIndex));
        break;
      }
    }
  }
  return blocks;
}

let parser: DOMParser | null = null;

function parseXml(source: string): Document {
  parser ??= new (new JSDOM('').window.DOMParser)() as DOMParser;
  return parser.parseFromString(source, 'image/svg+xml');
}

function isWellFormed(doc: Document): boolean {
  return doc.getElementsByTagName('parsererror').length === 0 && doc.documentElement.nodeName !== 'parsererror';
}

/**
 * The longest usable block is the drawing. Shorter ones are usually fragments
 * quoted in the explanation, and one that spans a code fence starts at an
 * `<svg>` that the text only mentions.
 */
export function extractSvg(reply: string): string | null {
  const blocks = findSvgBlocks(reply)
    .reverse()
    .sort((a, b) => Number(a.includes('```')) - Number(b.includes('```')) || b.length - a.length);
  const usable = blocks.slice(0, MAX_BLOCKS_PARSED).find((block) => {
    const doc = parseXml(block);
    return isWellFormed(doc) && doc.documentElement.namespaceURI === SVG_NAMESPACE;
  });
  return usable ?? blocks[0] ?? null;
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

/** True unless every address in the style or attribute points into the same file. */
function hasExternalAddress(css: string): boolean {
  if (/@import|\\|(image-set|image|src)\(|\/\/[^\s/]/i.test(css)) return true;
  return [...css.matchAll(/url\(\s*["']?\s*/gi)].some((m) => !LOCAL_REFERENCE_RE.test(css.slice(m.index + m[0].length)));
}

/** Browsers ignore white space and control characters inside the scheme of an address. */
function compact(address: string): string {
  return address.replace(/[\s\p{Cc}\p{Cf}]/gu, '');
}

export function checkSvg(svg: string): SvgCheck {
  const fail = (problem: string): SvgCheck => ({ valid: false, renderable: false, shapes: 0, problems: [problem] });
  if (/<!DOCTYPE|<!ENTITY/i.test(svg)) return fail('contains a DOCTYPE or entity declaration');

  const doc = parseXml(svg);
  const root = doc.documentElement;
  if (!isWellFormed(doc)) return fail('is not well-formed XML');
  if (root.localName !== 'svg' || root.namespaceURI !== SVG_NAMESPACE) {
    return fail('has no SVG namespace, so browsers will not draw it as an image');
  }

  const active = new Set<string>();
  const external = new Set<string>();
  const foreign = new Set<string>();
  let shapes = 0;
  const visit = (element: Element, insideDefinitions: boolean): void => {
    const tag = element.localName.toLowerCase();
    if (element.namespaceURI !== SVG_NAMESPACE) foreign.add(`<${element.nodeName}>`);
    if (ACTIVE_TAGS.has(tag)) active.add(`<${tag}>`);
    if (SHAPE_TAGS.has(tag) && !insideDefinitions) shapes += 1;
    if (tag === 'style' && hasExternalAddress(element.textContent ?? '')) external.add('<style>');
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.localName.toLowerCase();
      if (attribute.name.startsWith('xmlns') || TEXT_ATTRIBUTE_RE.test(name)) continue;
      if (/^on/.test(name)) active.add(`${name} attribute`);
      if (name === 'attributename' && /^(.*:)?(href|src|on.*)$/i.test(compact(attribute.value))) {
        active.add(`animated ${compact(attribute.value)}`);
      }
      const isReference = name === 'href' || name === 'src';
      // An animation lists several values, and each of them is used in turn.
      for (const value of ANIMATION_TAGS.has(tag) ? attribute.value.split(';') : [attribute.value]) {
        if (/^(javascript|vbscript|data:text)/i.test(compact(value))) active.add(`${name} link`);
        else if (isReference ? !LOCAL_REFERENCE_RE.test(compact(value)) : hasExternalAddress(value)) external.add(`${name} attribute`);
      }
    }
    if (element.hasAttribute('xml:base')) external.add('xml:base attribute');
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
  if (foreign.size > 0) problems.push(`contains elements that are not SVG: ${[...foreign].join(', ')}`);
  return {
    valid: problems.length === 0,
    renderable: active.size === 0 && external.size === 0 && foreign.size === 0,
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
