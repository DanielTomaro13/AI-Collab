import { useEffect, useState } from 'react';
import type { AttachmentInfo } from '../../shared/types.js';
import type { FullscreenContent } from './MarkdownView.js';

const urlOf = (picture: AttachmentInfo) => `/api/attachments/${encodeURIComponent(picture.id)}`;

interface TileProps {
  picture: AttachmentInfo;
  name: string;
  onExpand: (item: FullscreenContent) => void;
}

interface Tile {
  state: 'ok' | 'failed' | 'gone';
  /** A picture that failed is only loaded again by a new element. */
  attempt: number;
}

const tryAgain = (now: Tile): Tile =>
  now.state === 'failed' ? { state: 'ok', attempt: now.attempt + 1 } : now;

function PictureTile({ picture, name, onExpand }: TileProps) {
  const [{ state, attempt }, setTile] = useState<Tile>({ state: 'ok', attempt: 0 });
  const [shown, setShown] = useState(picture);
  const url = urlOf(picture);

  // Tries again by itself: with every fresh copy of the conversation, and when the phone is back online.
  if (shown !== picture) {
    setShown(picture);
    setTile(tryAgain);
  }
  useEffect(() => {
    const retry = () => setTile(tryAgain);
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, []);

  const handleError = () => {
    setTile((now) => ({ ...now, state: 'failed' }));
    fetch(url, { method: 'HEAD' })
      .then((res) => res.status === 404 && setTile((now) => ({ ...now, state: 'gone' })))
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
          ? setTile(tryAgain)
          : onExpand({ kind: 'image', title: picture.filename, imageUrl: url })
      }
    >
      {state === 'failed' ? (
        'Not loaded. Tap to try again'
      ) : (
        <img key={attempt} src={url} alt="" loading="lazy" decoding="async" onError={handleError} />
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
