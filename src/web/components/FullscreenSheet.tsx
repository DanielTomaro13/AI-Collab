import { useMemo, useState } from 'react';
import { useSheet } from '../lib/hooks.js';
import { sanitizeTableHtml } from '../lib/markdown.js';
import { CloseIcon, CopyIcon } from './Icons.js';
import { MarkdownView, type FullscreenContent } from './MarkdownView.js';

interface FullscreenSheetProps {
  item: FullscreenContent | null;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export function FullscreenSheet({ item, onClose, onToast }: FullscreenSheetProps) {
  const dialogRef = useSheet(item !== null);
  const [wrapLines, setWrapLines] = useState(false);

  const sanitizedTableHtml = useMemo(
    () => (item?.kind === 'table' && item.tableHtml ? sanitizeTableHtml(item.tableHtml) : ''),
    [item]
  );

  const handleCopy = () => {
    const text = item?.codeText ?? '';
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => onToast('Copied to clipboard'));
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog fullscreen-dialog"
      aria-label={item?.title ?? 'Expanded view'}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 className="sheet-title">{item?.title ?? 'Expanded View'}</h2>
        <div className="top-bar-actions">
          {item?.kind === 'code' && (
            <>
              <button
                type="button"
                className={wrapLines ? 'pill-btn active' : 'pill-btn'}
                onClick={() => setWrapLines((w) => !w)}
              >
                {wrapLines ? 'Wrap: On' : 'Wrap: Off'}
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
            aria-label="Close fullscreen view"
          >
            <CloseIcon />
          </button>
        </div>
      </div>

      <div className="sheet-body">
        {item?.kind === 'code' && (
          <pre className={wrapLines ? 'fullscreen-code-pre wrap' : 'fullscreen-code-pre'}>
            <code>{item.codeText ?? ''}</code>
          </pre>
        )}
        {item?.kind === 'table' && sanitizedTableHtml && (
          <div
            className="table-scroll-wrap"
            dangerouslySetInnerHTML={{ __html: sanitizedTableHtml }}
          />
        )}
        {item?.kind === 'markdown' && (
          <div className="fullscreen-markdown">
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
