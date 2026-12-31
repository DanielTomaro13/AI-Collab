import { useContext } from 'react';
import { formatSize } from '../../lib/machines.js';
import { WorkspaceOfTurns } from '../../lib/use-workspaces.js';
import { FileIcon } from '../Icons.js';

/** The files that went into the workspace with a question. They are there, so there is nothing to open here. */
export function GivenFiles({ messageId }: { messageId: string }) {
  const files = useContext(WorkspaceOfTurns).given.filter((file) => file.messageId === messageId);
  if (files.length === 0) return null;
  return (
    <ul className="sent-files" aria-label="Your files for the workspace">
      {files.map((file) => (
        <li key={file.id} className="sent-file given-file">
          <FileIcon />
          <span className="sent-file-text">
            <span className="sent-file-name" dir="auto">{file.name}</span>
            <span className="sent-file-facts">{formatSize(file.bytes)} · For the workspace</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
