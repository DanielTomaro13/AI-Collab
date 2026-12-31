import { useEffect, useMemo, useRef } from 'react';
import { renderSafeMarkdown } from '../lib/markdown.js';
import type { StepRef } from '../lib/work.js';

export interface FullscreenContent {
  /** A `file` is text like `code`, but its lines are wrapped until the owner changes that. */
  kind: 'code' | 'file' | 'table' | 'markdown' | 'image' | 'pages';
  title: string;
  codeText?: string;
  /** Shown above the text of a file. */
  note?: string;
  tableHtml?: string;
  markdown?: string;
  imageUrl?: string;
  /** The pages of a PDF, as pictures. */
  pageUrls?: string[];
  messageId?: string;
  /** Words to mark in the text, when it was opened from the search. */
  terms?: string[];
  /** Shown with its facts and controls instead of the text alone. */
  step?: StepRef;
}

interface MarkdownViewProps {
  content: string;
  onExpand?: (item: FullscreenContent) => void;
  onToast?: (msg: string) => void;
}

export function MarkdownView({ content, onExpand, onToast }: MarkdownViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const safeHtml = useMemo(() => renderSafeMarkdown(content), [content]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Enhance code blocks with Copy + Expand buttons via safe DOM APIs
    const codeWraps = el.querySelectorAll('.code-block-wrap');
    codeWraps.forEach((wrap) => {
      if (wrap.querySelector('.code-block-toolbar')) return;
      const pre = wrap.querySelector('pre');
      const code = pre?.querySelector('code');
      if (!pre || !code) return;

      const langMatch = code.className.match(/language-([a-z0-9_+#.-]+)/i);
      const lang = langMatch?.[1] ?? 'code';

      const toolbar = document.createElement('div');
      toolbar.className = 'code-block-toolbar';

      const langSpan = document.createElement('span');
      langSpan.className = 'code-block-lang';
      langSpan.textContent = lang;

      const actions = document.createElement('div');
      actions.className = 'code-block-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-action-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => {
        const text = code.textContent ?? '';
        void navigator.clipboard?.writeText(text).then(() => {
          copyBtn.textContent = 'Copied';
          onToast?.('Code copied');
          window.setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1600);
        });
      });

      actions.appendChild(copyBtn);

      if (onExpand) {
        const expandBtn = document.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'code-action-btn';
        expandBtn.textContent = 'Full size';
        expandBtn.addEventListener('click', () => {
          onExpand({
            kind: 'code',
            title: lang === 'code' ? 'Code' : `Code (${lang})`,
            codeText: code.textContent ?? '',
          });
        });
        actions.appendChild(expandBtn);
      }

      toolbar.appendChild(langSpan);
      toolbar.appendChild(actions);
      wrap.insertBefore(toolbar, pre);
    });

    // Enhance wide tables with Expand button
    if (onExpand) {
      const tableWraps = el.querySelectorAll('.table-scroll-wrap');
      tableWraps.forEach((wrap) => {
        if (wrap.querySelector('.table-toolbar')) return;
        const table = wrap.querySelector('table');
        if (!table) return;

        const bar = document.createElement('div');
        bar.className = 'table-toolbar';

        const expandBtn = document.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'card-action-btn';
        expandBtn.textContent = 'Full size';
        expandBtn.setAttribute('aria-label', 'Open the table full size');
        expandBtn.addEventListener('click', () => {
          onExpand({
            kind: 'table',
            title: 'Table',
            tableHtml: table.outerHTML,
          });
        });

        bar.appendChild(expandBtn);
        wrap.insertBefore(bar, table);
      });
    }
  }, [safeHtml, onExpand, onToast]);

  return (
    <div
      ref={containerRef}
      className="markdown-body"
      // Strictly sanitized by DOMPurify inside renderSafeMarkdown()
      dangerouslySetInnerHTML={{ __html: safeHtml }}
    />
  );
}
