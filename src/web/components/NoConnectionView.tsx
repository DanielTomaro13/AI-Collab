interface NoConnectionViewProps {
  /** The phone itself has no connection. Otherwise only the Mac does not answer. */
  offline: boolean;
  /** The owner has just signed out here, which the Mac has not heard yet. */
  signedOut?: boolean;
  onRetry: () => void;
}

/** Without the Mac and without anything saved here, there is nothing to read and nobody to sign in to. */
export function NoConnectionView({ offline, signedOut = false, onRetry }: NoConnectionViewProps) {
  return (
    <main className="pairing-screen">
      <section className="pairing-card" aria-labelledby="no-connection-title">
        <div className="pairing-head" role="status">
          <img
            src="/icons/icon.svg"
            alt="AI-Collab"
            className="empty-state-logo"
            width={64}
            height={64}
          />
          <h1 id="no-connection-title" className="sheet-title">
            {offline ? 'No internet connection' : 'Your Mac cannot be reached'}
          </h1>
          <p className="option-card-desc">
            {offline
              ? 'AI-Collab runs on your Mac and needs a connection to it.'
              : 'It may be asleep, or Tailscale is off on your Mac or on this device.'}
          </p>
          {signedOut ? (
            <p className="option-card-desc">
              You signed out here, and your conversations were removed from this device. Your Mac
              does not know that yet, so for your Mac this device is still connected. Leave this
              page open, or open it again later. Then your Mac signs the device out as soon as it
              can be reached.
            </p>
          ) : (
            <p className="option-card-desc">
              No conversations are saved on this device yet. The app opens by itself as soon as your
              Mac answers.
            </p>
          )}
        </div>
        <button type="button" className="btn-primary" onClick={onRetry}>
          Try again
        </button>
      </section>
    </main>
  );
}
