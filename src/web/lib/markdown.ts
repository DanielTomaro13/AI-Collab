import DOMPurify from 'dompurify';
import { Marked, Renderer } from 'marked';

const SAFE_URI_RE = /^(?:https?:|mailto:)/i;
const SAFE_LANG_RE = /^[a-zA-Z0-9_+#.-]{1,32}$/;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeUrl(href: string | null | undefined): href is string {
  if (!href) return false;
  const trimmed = href.trim();
  return SAFE_URI_RE.test(trimmed);
}

const renderer = new Renderer();

// Convert Markdown images ![alt](href) into plain clickable links — NEVER <img>
// (defends against Markdown image exfiltration / tracking pixels)
renderer.image = function ({ href, text }) {
  const label = (text || '').trim() || 'link';
  const safeLabel = escapeHtml(label);
  if (isSafeUrl(href)) {
    return `<a href="${escapeHtml(href.trim())}" target="_blank" rel="noopener noreferrer nofollow">[Image: ${safeLabel}]</a>`;
  }
  return `[Image: ${safeLabel}]`;
};

renderer.code = function ({ text, lang }) {
  const cleanLang = (lang || '').trim().split(/\s+/)[0] || '';
  const langClass = SAFE_LANG_RE.test(cleanLang)
    ? ` class="language-${escapeHtml(cleanLang.toLowerCase())}"`
    : '';
  // Blank lines at the end would show as empty space, and copying them would run a pasted command.
  return `<div class="code-block-wrap"><pre><code${langClass}>${escapeHtml(text.trimEnd())}</code></pre></div>\n`;
};

// A form field cannot be shown, but whether a task is done should not get lost with it
renderer.checkbox = function ({ checked }) {
  return `<span class="task-mark">${checked ? '☑' : '☐'}</span> `;
};

renderer.table = function (token) {
  const headerCells = token.header
    .map((cell) => `<th>${this.parser.parseInline(cell.tokens)}</th>`)
    .join('');
  const bodyRows = token.rows
    .map((row) => {
      const cols = row
        .map((cell) => `<td>${this.parser.parseInline(cell.tokens)}</td>`)
        .join('');
      return `<tr>${cols}</tr>`;
    })
    .join('');
  return `<div class="table-scroll-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>\n`;
};

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer,
});

const FORBID_TAGS = [
  'img',
  'svg',
  'math',
  'iframe',
  'object',
  'embed',
  'style',
  'form',
  'input',
  'textarea',
  'select',
  'option',
  'button',
  // The app looks for an open one to find out whether a sheet is on the screen
  'dialog',
  'script',
  'video',
  'audio',
  'source',
  'picture',
  'canvas',
  'link',
  'meta',
  'base',
];

const FORBID_ATTR = [
  'style',
  'onerror',
  'onload',
  'onclick',
  'onmouseover',
  'onfocus',
  'srcset',
  'formaction',
  'xlink:href',
];

const ALLOWED_ATTR = ['href', 'title', 'target', 'rel', 'class', 'open', 'colspan', 'rowspan'];

/** The classes this file writes itself. Any other one would borrow a look from the app. */
const OWN_CLASS_RE = /^(?:code-block-wrap|table-scroll-wrap|task-mark|language-[a-z0-9_+#.-]{1,32})$/;

let hookRegistered = false;

function ensurePurifyHook(): void {
  if (hookRegistered || typeof DOMPurify.addHook !== 'function') return;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.hasAttribute('class')) {
      const own = [...node.classList].filter((name) => OWN_CLASS_RE.test(name));
      if (own.length > 0) node.setAttribute('class', own.join(' '));
      else node.removeAttribute('class');
    }
    if (node.tagName === 'A') {
      const href = node.getAttribute('href');
      if (!isSafeUrl(href)) {
        node.removeAttribute('href');
      } else {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer nofollow');
      }
    }
  });
  hookRegistered = true;
}

function toHtml(md: string): string {
  try {
    return markedInstance.parse(md, { async: false });
  } catch {
    // Quotes or lists inside each other, thousands deep: the text alone is better than an empty screen
    return `<pre>${escapeHtml(md)}</pre>`;
  }
}

/**
 * Renders untrusted Markdown into strictly sanitized HTML:
 * - Zero <img>, <svg>, <math>, <iframe>, <object>, <embed>, <style>, <form>, <input>, <dialog>, <script>
 * - Zero data-* or inline style/event attributes
 * - Markdown images converted to plain clickable links
 * - Only the class names written here, so an answer cannot dress up as a part of the app
 * - All <a> links restricted to https:/http:/mailto: and forced rel="noopener noreferrer nofollow" target="_blank"
 */
export function renderSafeMarkdown(md: string): string {
  if (!md) return '';
  ensurePurifyHook();

  return DOMPurify.sanitize(toHtml(md), {
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: SAFE_URI_RE,
    KEEP_CONTENT: true,
    RETURN_TRUSTED_TYPE: false,
  });
}

const TABLE_ALLOWED_TAGS = [
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  'code',
  'strong',
  'em',
  'br',
  'a',
  'span',
];

const TABLE_ALLOWED_ATTR = ['href', 'target', 'rel', 'colspan', 'rowspan', 'align'];

/**
 * Strictly sanitizes extracted Markdown table HTML before rendering in FullscreenSheet.
 */
export function sanitizeTableHtml(html: string): string {
  if (!html) return '';
  ensurePurifyHook();

  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: TABLE_ALLOWED_TAGS,
    ALLOWED_ATTR: TABLE_ALLOWED_ATTR,
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: SAFE_URI_RE,
    KEEP_CONTENT: true,
    RETURN_TRUSTED_TYPE: false,
  });
}
