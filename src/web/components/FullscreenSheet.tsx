import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { markWords, unmarkWords } from '../lib/find.js';
import { useSheet } from '../lib/hooks.js';
import { sanitizeTableHtml } from '../lib/markdown.js';
import { BrokenPanel, ErrorBoundary } from './ErrorBoundary.js';
import { CloseIcon, CopyIcon } from './Icons.js';
import { MarkdownView, type FullscreenContent } from './MarkdownView.js';
import { BigPicture } from './SentPictures.js';

interface FullscreenSheetProps {
  item: FullscreenContent | null;
  onClose: () => void;
  onToast: (msg: string) => void;
  /** What to show for a step of an agent. */
  children?: ReactNode;
}

export function FullscreenSheet({ item, onClose, onToast, children }: FullscreenSheetProps) {
  const dialogRef = useSheet(item !== null);
  const [wraps, setWraps] = useState({ code: false, file: true });
  const textKind = item?.kind === 'code' || item?.kind === 'file' ? item.kind : null;
  const wrapLines = textKind !== null && wraps[textKind];
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => setZoomed(false), [item]);
  const textRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!item?.terms || !textRef.current) return;
    markWords(textRef.current, item.terms)?.startContainer.parentElement?.scrollIntoView({ block: 'center' });
    return unmarkWords;
  }, [item]);

  const sanitizedTableHtml = useMemo(
    () => (item?.kind === 'table' && item.tableHtml ? sanitizeTableHtml(item.tableHtml) : ''),
    [item]
  );

  const handleCopy = () => {
    const text = item?.codeText ?? '';
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => onToast('Copied'));
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog fullscreen-dialog"
      aria-label={item?.title ?? 'Full size'}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 className="sheet-title">{item?.title ?? 'Full size'}</h2>
        <div className="top-bar-actions">
          {(item?.kind === 'image' || item?.kind === 'pages') && (
            <button
              type="button"
              className={zoomed ? 'pill-btn active' : 'pill-btn'}
              aria-pressed={zoomed}
              onClick={() => setZoomed((z) => !z)}
            >
              Zoom in
            </button>
          )}
          {textKind && (
            <>
              <button
                type="button"
                className={wrapLines ? 'pill-btn active' : 'pill-btn'}
                aria-pressed={wrapLines}
                onClick={() => setWraps((w) => ({ ...w, [textKind]: !w[textKind] }))}
              >
                Wrap lines
              </button>
              <button type="button" className="pill-btn" onClick={handleCopy}>
                <CopyIcon />
                Copy
              </button>
            </>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close"
          >
            <CloseIcon />
          </button>
        </div>
      </div>

      <div className="sheet-body">
        {item?.note && <p className="option-card-desc">{item.note}</p>}
        {textKind && (
          <pre className={wrapLines ? 'fullscreen-code-pre wrap' : 'fullscreen-code-pre'}>
            <code>{item?.codeText ?? ''}</code>
          </pre>
        )}
        {item?.kind === 'image' && item.imageUrl && (
          <BigPicture key={item.imageUrl} url={item.imageUrl} name={item.title} zoomed={zoomed} />
        )}
        {item?.kind === 'pages' &&
          item.pageUrls?.map((url, i) => <BigPicture key={i} url={url} name={`Page ${i + 1} of ${item.title}`} zoomed={zoomed} />)}
        {item?.kind === 'table' && sanitizedTableHtml && (
          <div
            className="table-scroll-wrap"
            dangerouslySetInnerHTML={{ __html: sanitizedTableHtml }}
          />
        )}
        {item?.step && (
          <ErrorBoundary fallback={<BrokenPanel />} drawn={item}>
            {children}
          </ErrorBoundary>
        )}
        {item?.kind === 'markdown' && !item.step && (
          <div className="fullscreen-markdown" ref={textRef}>
            {item.markdown?.trim() ? (
              <MarkdownView content={item.markdown} onToast={onToast} />
            ) : (
              <p className="option-card-desc">Nothing written yet. The text appears here as soon as there is some.</p>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
