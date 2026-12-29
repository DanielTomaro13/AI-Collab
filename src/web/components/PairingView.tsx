import { useState } from 'react';
import { api, ApiClientError, type AccessEnded } from '../lib/api.js';
import { ERROR_CODES, type AccountProblem } from '../../shared/errors.js';

const ENDED: Record<NonNullable<AccessEnded>, { title: string; text: string }> = {
  revoked: {
    title: 'This device was removed',
    text: 'Somebody removed it from AI-Collab, on your Mac or on another device. The conversations and unsent text that were saved here are deleted.',
  },
  expired: {
    title: 'This device was signed out',
    text: 'A sign-in only lasts for a while, and this one has run out. The conversations that were saved here are deleted. What you had not sent yet is back after you connect again.',
  },
};

/** The address is right, but the Tailscale account of this device is not let in. */
const ACCOUNT: Record<AccountProblem, { title: string; text: string }> = {
  account_not_allowed: {
    title: 'This account is not allowed yet',
    text: 'AI-Collab does not let the Tailscale account of this device in. On your Mac, add the name of the account to the line TAILSCALE_ALLOWED_LOGINS in the file .env, with a comma between two names. Then restart AI-Collab.',
  },
  no_account_allowed: {
    title: 'No account is allowed yet',
    text: 'On your Mac, write the name of your Tailscale account into the line TAILSCALE_ALLOWED_LOGINS in the file .env. Then restart AI-Collab.',
  },
  account_changed: {
    title: 'This device has changed its account',
    text: 'It was connected with another Tailscale account. Choose that one again in the Tailscale app here. Or remove this device in AI-Collab on your Mac, under Settings → Phone & Devices, and connect it again.',
  },
};

interface PairingViewProps {
  pairingInProgress: boolean;
  initialError: string | null;
  /** The answer of the server, when it does not let anybody sign in from here. */
  accessDenied?: ApiClientError | null;
  /** Set on a device that was signed in before. */
  accessEnded?: AccessEnded;
  onPaired: () => void;
  onRetryAccess?: () => void;
}

export function PairingView({
  pairingInProgress,
  initialError,
  accessDenied = null,
  accessEnded = null,
  onPaired,
  onRetryAccess,
}: PairingViewProps) {
  const [pin, setPin] = useState('');
  const [deviceLabel, setDeviceLabel] = useState(() => {
    if (typeof navigator === 'undefined') return 'Mobile Device';
    const ua = navigator.userAgent;
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Android/i.test(ua)) return 'Android Phone';
    if (/Macintosh/i.test(ua)) return 'Mac Browser';
    return 'Web Device';
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const account = accessDenied?.reason ? ACCOUNT[accessDenied.reason] : undefined;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pin.replace(/\s+/g, '');
    if (cleaned.length < 6) {
      setError('Type in the 6-digit PIN from your Mac.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await api.pairWithPin(cleaned, deviceLabel.trim() || 'Phone');
      onPaired();
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.code === ERROR_CODES.AUTH_PIN_LOCKED) {
          setError(
            'That was wrong 5 times, so this PIN no longer works. Run npm run auth:pair on your Mac for a new one.'
          );
        } else {
          setError(err.message);
        }
      } else {
        setError('Could not connect. Check that your Mac is on and Tailscale is running on both devices.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="pairing-screen">
      <section className="pairing-card" aria-labelledby="pairing-title">
        <div className="pairing-head">
          <img
            src="/icons/icon.svg"
            alt="AI-Collab"
            className="empty-state-logo"
            width={64}
            height={64}
          />
          <h1 id="pairing-title" className="sheet-title">
            {account
              ? 'Your Tailscale account'
              : accessDenied
                ? 'Open your Tailscale address'
                : 'Connect this device'}
          </h1>
          <p className="option-card-desc">
            {account
              ? 'The address is right, but this device cannot connect yet.'
              : accessDenied
                ? 'This address does not go through Tailscale, so you cannot sign in here.'
                : pairingInProgress
                  ? 'Checking the code…'
                  : 'Scan the QR code on your Mac, or type in the 6-digit PIN it shows.'}
          </p>
        </div>

        {!accessDenied && accessEnded && (
          <div className="notice-box" role="status">
            <strong>{ENDED[accessEnded].title}</strong>
            <span>{ENDED[accessEnded].text}</span>
          </div>
        )}

        {accessDenied && (
          <div className="error-box" role="alert">
            <span className="error-box-title">{account?.title ?? 'Wrong address'}</span>
            <span>
              {account?.text ??
                `Open the Tailscale address of your Mac instead: https://<your-mac>.<your-tailnet>.ts.net. ${accessDenied.message}`}
            </span>
          </div>
        )}

        {!accessDenied && (error || initialError) && (
          <div className="error-box" role="alert">
            <span className="error-box-title">That did not work</span>
            <span>{error || initialError}</span>
          </div>
        )}

        {accessDenied && onRetryAccess && (
          <button type="button" className="btn-primary" onClick={onRetryAccess}>
            Retry connection
          </button>
        )}

        {!accessDenied && !pairingInProgress && (
          <form onSubmit={handleSubmit} className="field-group">
            <label htmlFor="pairing-pin" className="field-label">
              6-digit PIN
            </label>
            <input
              id="pairing-pin"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9\s]*"
              maxLength={8}
              placeholder="000000"
              className="pairing-pin-input"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/[^\d\s]/g, ''))}
              disabled={submitting}
              required
            />

            <label htmlFor="device-label" className="field-label">
              Name of this device
            </label>
            <input
              id="device-label"
              type="text"
              className="field-input"
              maxLength={60}
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              disabled={submitting}
            />

            <button type="submit" className="btn-primary" disabled={submitting}>
              {submitting ? 'Connecting…' : 'Connect'}
            </button>
          </form>
        )}

        <p className="option-card-desc">
          {account ? (
            <>
              The Tailscale app shows the account of this device. On the Mac,{' '}
              <code>npm run doctor</code> checks the line in .env.
            </>
          ) : accessDenied ? (
            <>
              On your phone or Mac, open{' '}
              <code>https://&lt;your-mac&gt;.&lt;your-tailnet&gt;.ts.net</code> after running{' '}
              <code>tailscale serve --bg http://127.0.0.1:8787</code> on the Mac.
            </>
          ) : (
            <>
              To get a code, open Settings → Phone &amp; Devices in AI-Collab on your Mac, or run{' '}
              <code>npm run auth:pair</code> there.
            </>
          )}
        </p>
      </section>
    </main>
  );
}
