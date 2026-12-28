import { useEffect, useRef, useState } from 'react';
import type { AttachmentInfo } from '../../shared/types.js';
import { api, ApiClientError } from '../lib/api.js';
import { formatFileSize } from '../lib/text-files.js';
import { FileIcon } from './Icons.js';
import type { FullscreenContent } from './MarkdownView.js';

type Opening = 'no' | 'yes' | 'failed' | 'gone';

const OPENING_LABELS: Record<Exclude<Opening, 'no'>, string> = {
  yes: 'Opening…',
  failed: 'Not opened. Tap to try again',
  gone: 'No longer there',
};

interface FileCardProps {
  file: AttachmentInfo;
  onExpand: (item: FullscreenContent) => void;
}

function FileCard({ file, onExpand }: FileCardProps) {
  const [opening, setOpening] = useState<Opening>('no');
  // The text can arrive after the owner went to another conversation.
  const shownRef = useRef(false);
  useEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);

  const open = async () => {
    setOpening('yes');
    try {
      const codeText = await api.getAttachmentText(file.id);
      if (!shownRef.current) return;
      setOpening('no');
      onExpand({
        kind: 'file',
        title: file.filename,
        codeText,
        ...(file.shortened
          ? { note: 'This file was long, so the agents only got the text below.' }
          : {}),
      });
    } catch (err) {
      setOpening(err instanceof ApiClientError && err.status === 404 ? 'gone' : 'failed');
    }
  };

  const size = formatFileSize(file.sizeBytes);
  return (
    <button
      type="button"
      className="sent-file"
      disabled={opening === 'yes' || opening === 'gone'}
      onClick={() => void open()}
    >
      <FileIcon />
      <span className="sent-file-text">
        <span className="sent-file-name">{file.filename}</span>
        <span className="sent-file-facts" aria-live="polite">
          {opening === 'no' ? `${size}${file.shortened ? ' · Shortened' : ''}` : OPENING_LABELS[opening]}
        </span>
      </span>
    </button>
  );
}

interface SentFilesProps {
  files: AttachmentInfo[];
  onExpand: (item: FullscreenContent) => void;
}

/** The text files that the owner sent along with a question. */
export function SentFiles({ files, onExpand }: SentFilesProps) {
  return (
    <ul className="sent-files" aria-label="Your files">
      {files.map((file) => (
        <li key={file.id}>
          <FileCard file={file} onExpand={onExpand} />
        </li>
      ))}
    </ul>
  );
}
