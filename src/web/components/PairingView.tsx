import { useState } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { ERROR_CODES } from '../../shared/errors.js';

interface PairingViewProps {
  pairingInProgress: boolean;
  initialError: string | null;
  accessDeniedMessage?: string | null;
  onPaired: () => void;
  onRetryAccess?: () => void;
}

export function PairingView({
  pairingInProgress,
  initialError,
  accessDeniedMessage = null,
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
  const accessDenied = Boolean(accessDeniedMessage);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pin.replace(/\s+/g, '');
    if (cleaned.length < 6) {
      setError('Enter the 6-digit pairing PIN from your Mac.');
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
            'PIN locked after 5 failed attempts. Run `npm run auth:pair` on your Mac to generate a fresh pairing code.'
          );
        } else {
          setError(err.message);
        }
      } else {
        setError('Could not complete pairing. Verify your Mac is reachable over Tailscale.');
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
            {accessDenied ? 'Open Tailscale HTTPS' : 'Pair this Device'}
          </h1>
          <p className="option-card-desc">
            {accessDenied
              ? 'This origin cannot complete Tailscale identity checks, so pairing is unavailable here.'
              : pairingInProgress
                ? 'Verifying your one-time QR pairing token…'
                : 'Scan the QR code from your Mac or enter the 6-digit pairing PIN.'}
          </p>
        </div>

        {accessDenied && (
          <div className="error-box" role="alert">
            <span className="error-box-title">Tailscale HTTPS required</span>
            <span>{accessDeniedMessage}</span>
          </div>
        )}

        {!accessDenied && (error || initialError) && (
          <div className="error-box" role="alert">
            <span className="error-box-title">Pairing Error</span>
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
              6-Digit Pairing PIN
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
              Device Name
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
              {submitting ? 'Pairing…' : 'Pair Device'}
            </button>
          </form>
        )}

        <p className="option-card-desc">
          {accessDenied ? (
            <>
              On your phone or Mac, open{' '}
              <code>https://&lt;your-mac&gt;.&lt;your-tailnet&gt;.ts.net</code> after running{' '}
              <code>tailscale serve --bg http://127.0.0.1:8787</code>. Do not use{' '}
              <code>http://127.0.0.1:8787</code> for remote or Tailscale-authenticated access.
            </>
          ) : (
            <>
              On your Mac, run <code>npm run auth:pair</code> or open Settings → Devices &amp; Pairing
              to generate a QR code or PIN.
            </>
          )}
        </p>
      </section>
    </main>
  );
}
