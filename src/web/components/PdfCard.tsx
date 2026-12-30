import { useState } from 'react';
import type { ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { joinNames } from '../lib/format.js';
import type { PendingPdf } from '../lib/pending-pdfs.js';
import { CloseIcon, FileIcon } from './Icons.js';

interface PdfCardProps {
  pdf: PendingPdf;
  /** Who can look at pictures: of the chosen agents, and of the others that are ready. */
  lookers: { chosen: ProviderId[]; others: ProviderId[] };
  roomForPictures: number;
  onUnlock: (password: string) => void;
  onDraw: (count: number) => void;
  onRemove: () => void;
}

function PasswordForm({ pdf, onUnlock }: Pick<PdfCardProps, 'pdf' | 'onUnlock'>) {
  const [password, setPassword] = useState('');
  return (
    <form
      className="pdf-card-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (password) onUnlock(password);
      }}
    >
      <p role="status">
        {pdf.wrongPassword
          ? 'That password is not right. Try again.'
          : 'This PDF is locked. Type its password to open it.'}
      </p>
      <div className="pdf-card-row">
        <input
          type="password"
          className="pdf-password"
          aria-label={`Password of ${pdf.name}`}
          autoComplete="off"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button type="submit" className="btn-secondary" disabled={!password}>
          Open
        </button>
      </div>
      <p className="pdf-card-hint">The password stays on this device. It is not saved.</p>
    </form>
  );
}

function PictureOffer({
  pdf,
  lookers,
  roomForPictures,
  onDraw,
}: Pick<PdfCardProps, 'pdf' | 'lookers' | 'roomForPictures' | 'onDraw'>) {
  const count = Math.min(pdf.pages, roomForPictures);
  const names = joinNames(lookers.others.map((id) => agentName(id)), 'or');
  let advice = 'You can send its pages as pictures instead.';
  if (lookers.chosen.length === 0) {
    advice = names
      ? `The agents can only look at pictures of its pages. Choose ${names} for that.`
      : 'No agent that is ready can look at pictures. If you can mark the text in another app, copy it and paste it here.';
  } else if (count === 0) {
    advice = 'Take a picture out first, then the pages can be sent as pictures.';
  } else if (count < pdf.pages) {
    advice = `It has ${pdf.pages} pages. You can send ${count === 1 ? 'the first one as a picture' : `the first ${count} as pictures`} instead.`;
  }
  return (
    <div className="pdf-card-form">
      <p role="status">No text can be read in this PDF. It may be a scan. {advice}</p>
      {lookers.chosen.length > 0 && count > 0 && (
        <button type="button" className="btn-secondary" onClick={() => onDraw(count)}>
          {count === 1 ? 'Add 1 page as a picture' : `Add ${count} pages as pictures`}
        </button>
      )}
    </div>
  );
}

/** A PDF in the message box that is still read, or that needs a decision of the owner. */
export function PdfCard({ pdf, lookers, roomForPictures, onUnlock, onDraw, onRemove }: PdfCardProps) {
  const progress = pdf.pictures > 0 ? 'Making pictures…' : 'Reading…';
  return (
    <div className={pdf.step === 'reading' ? 'attachment-chip' : 'attachment-chip pdf-card'}>
      <div className="pdf-card-head">
        <span className="attachment-thumb attachment-file-icon">
          <FileIcon />
        </span>
        <span className="attachment-name" dir="auto">{pdf.name}</span>
        {pdf.step === 'reading' && (
          <span className="pdf-progress" role="status">
            {progress}
          </span>
        )}
        <button
          type="button"
          className="icon-btn attachment-remove-btn"
          aria-label={`Remove ${pdf.name}`}
          onClick={onRemove}
        >
          <CloseIcon size={14} />
        </button>
      </div>
      {pdf.step === 'password' && <PasswordForm key={pdf.id} pdf={pdf} onUnlock={onUnlock} />}
      {pdf.step === 'unreadable' && (
        <PictureOffer pdf={pdf} lookers={lookers} roomForPictures={roomForPictures} onDraw={onDraw} />
      )}
    </div>
  );
}
