import { useEffect, useState } from 'react';
import type { AttachmentInfo } from '../../shared/types.js';
import type { FullscreenContent } from './MarkdownView.js';

const urlOf = (picture: AttachmentInfo) => `/api/attachments/${encodeURIComponent(picture.id)}`;

interface TileProps {
  picture: AttachmentInfo;
  name: string;
  onExpand: (item: FullscreenContent) => void;
}

function PictureTile({ picture, name, onExpand }: TileProps) {
  const [state, setState] = useState<'ok' | 'failed' | 'gone'>('ok');
  const url = urlOf(picture);

  // Tries again by itself: with every fresh copy of the conversation, and when the phone is back online.
  useEffect(() => {
    const retry = () => setState((now) => (now === 'failed' ? 'ok' : now));
    retry();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [picture]);

  const handleError = () => {
    setState('failed');
    fetch(url, { method: 'HEAD' })
      .then((res) => res.status === 404 && setState('gone'))
      .catch(() => {
        // No connection, so it may still be there
      });
  };

  if (state === 'gone') {
    return (
      <div className="sent-picture note">
        <span className="sr-only">{name}. </span>
        No longer there
      </div>
    );
  }
  return (
    <button
      type="button"
      className={state === 'failed' ? 'sent-picture note' : 'sent-picture'}
      aria-label={state === 'failed' ? `${name}, not loaded. Try again` : name}
      onClick={() =>
        state === 'failed'
          ? setState('ok')
          : onExpand({ kind: 'image', title: picture.filename, imageUrl: url })
      }
    >
      {state === 'failed' ? (
        'Not loaded. Tap to try again'
      ) : (
        <img src={url} alt="" loading="lazy" decoding="async" onError={handleError} />
      )}
    </button>
  );
}

interface SentPicturesProps {
  pictures: AttachmentInfo[];
  onExpand: (item: FullscreenContent) => void;
}

/** What the owner sent along with a question. */
export function SentPictures({ pictures, onExpand }: SentPicturesProps) {
  return (
    <ul className="sent-pictures" aria-label="Your pictures">
      {pictures.map((picture, i) => (
        <li key={picture.id}>
          <PictureTile
            picture={picture}
            name={
              pictures.length > 1
                ? `Picture ${i + 1} of ${pictures.length}: ${picture.filename}`
                : `Picture: ${picture.filename}`
            }
            onExpand={onExpand}
          />
        </li>
      ))}
    </ul>
  );
}

/** One picture on the whole screen. Bigger than that, it can be moved around. */
export function BigPicture({ url, name, zoomed }: { url: string; name: string; zoomed: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <p className="option-card-desc">
        This picture cannot be loaded right now. Close it and try again later.
      </p>
    );
  }
  return (
    <div className="big-picture">
      <img
        src={url}
        alt={name}
        className={zoomed ? 'zoomed' : undefined}
        onError={() => setFailed(true)}
      />
    </div>
  );
}
