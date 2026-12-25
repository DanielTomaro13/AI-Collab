import { useState } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { ERROR_CODES } from '../../shared/errors.js';

interface PairingViewProps {
  pairingInProgress: boolean;
  initialError: string | null;
  onPaired: () => void;
}

export function PairingView({
  pairingInProgress,
  initialError,
  onPaired,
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
            Pair this Device
          </h1>
          <p className="option-card-desc">
            {pairingInProgress
              ? 'Verifying your one-time QR pairing token…'
              : 'Scan the QR code from your Mac or enter the 6-digit pairing PIN.'}
          </p>
        </div>

        {(error || initialError) && (
          <div className="error-box" role="alert">
            <span className="error-box-title">Pairing Error</span>
            <span>{error || initialError}</span>
          </div>
        )}

        {!pairingInProgress && (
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
          On your Mac, run <code>npm run auth:pair</code> or open Settings → Devices &amp; Pairing
          to generate a QR code or PIN.
        </p>
      </section>
    </main>
  );
}
