import { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  api,
  type PairingOfferResponse,
} from '../lib/api.js';
import { formatRelativeTime } from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { pushSupported as canUsePush, turnOnPush } from '../lib/push.js';
import { formatCount } from '../lib/work.js';
import { TabStrip } from './Choices.js';
import { ConfirmButton } from './ConfirmButton.js';
import { CloseIcon, CopyIcon, TrashIcon } from './Icons.js';

export type ThemePref = 'system' | 'dark' | 'light';
export type SettingsTab = 'general' | 'devices' | 'tokens';

const THEME_LABELS: Record<ThemePref, string> = {
  system: 'Same as device',
  dark: 'Dark',
  light: 'Light',
};

const TABS: ReadonlyArray<{ value: SettingsTab; label: string }> = [
  { value: 'general', label: 'General' },
  { value: 'devices', label: 'Phone & Devices' },
  { value: 'tokens', label: 'Shortcuts' },
];

const NOT_CHANGED = 'Could not save that. Nothing was changed.';

interface SettingsSheetProps {
  open: boolean;
  initialTab: SettingsTab;
  activeThreadId: string | null;
  themePref: ThemePref;
  /** Opens "Your AIs", where everything about each of them is. */
  onOpenAis: () => void;
  onChangeTheme: (pref: ThemePref) => void;
  onSignOut: () => Promise<void>;
  onClose: () => void;
  onToast: (msg: string) => void;
}

/** A list that only the Mac knows. As long as it did not answer, nothing is said about what is in it. */
function useMacList<T>(ask: () => Promise<T[]>) {
  const [list, setList] = useState<T[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      setList(await ask());
      setFailed(false);
    } catch {
      setList(null);
      setFailed(true);
    }
  }, [ask]);
  return { list, failed, load };
}

function ListNotThere({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  if (!failed) return <span className="option-card-desc">Loading…</span>;
  return (
    <div className="settings-row" role="status">
      <span className="option-card-desc">Could not get this list from your Mac.</span>
      <button type="button" className="pill-btn" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** What else happens when a device is signed out. */
function PausesTasks({ count = 0, where }: { count?: number; where: 'here' | 'there' }) {
  if (count === 0) return null;
  return (
    <div className="option-card-desc">
      Signing out also pauses {formatCount(count, 'scheduled task')} switched on {where}.
    </div>
  );
}

export function SettingsSheet({
  open,
  initialTab,
  activeThreadId,
  themePref,
  onOpenAis,
  onChangeTheme,
  onSignOut,
  onClose,
  onToast,
}: SettingsSheetProps) {
  const dialogRef = useSheet(open);
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  // Devices & QR Pairing
  const { list: sessions, failed: sessionsFailed, load: loadDevices } = useMacList(api.listSessions);
  const tasksFromHere = sessions?.find(({ current }) => current)?.tasks;
  const [pairingOffer, setPairingOffer] = useState<PairingOfferResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [loadingQr, setLoadingQr] = useState(false);

  // Automation Tokens
  const { list: tokens, failed: tokensFailed, load: loadTokens } = useMacList(api.listTokens);
  const [newTokenLabel, setNewTokenLabel] = useState('');
  const [createdTokenSecret, setCreatedTokenSecret] = useState<string | null>(null);

  // Web Push
  const [pushSupported, setPushSupported] = useState(false);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, open]);

  const checkPushStatus = useCallback(async () => {
    setPushSupported(canUsePush());
    if (!canUsePush()) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      setPushSubscribed(Boolean(sub));
    } catch {
      setPushSubscribed(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void checkPushStatus();
    if (tab === 'general' || tab === 'devices') void loadDevices();
    if (tab === 'tokens') void loadTokens();
  }, [open, tab, checkPushStatus, loadDevices, loadTokens]);

  const handleGenerateQr = async () => {
    setLoadingQr(true);
    try {
      const offer = await api.createPairingOffer();
      setPairingOffer(offer);
      const targetUrl =
        activeThreadId && !offer.qrUrl.includes('/t/')
          ? offer.qrUrl.replace(/(\/?#)/, `/t/${encodeURIComponent(activeThreadId)}#`)
          : offer.qrUrl;
      const dataUrl = await QRCode.toDataURL(targetUrl, {
        width: 220,
        margin: 1,
        errorCorrectionLevel: 'M',
      });
      setQrDataUrl(dataUrl);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not make a code. Try again.');
    } finally {
      setLoadingQr(false);
    }
  };

  const handleTogglePush = async () => {
    if (!pushSupported || pushBusy) return;
    setPushBusy(true);
    try {
      if (pushSubscribed) {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api.unsubscribePush(sub.endpoint);
          await sub.unsubscribe();
        }
        setPushSubscribed(false);
        onToast('Notifications are off');
      } else {
        const problem = await turnOnPush();
        setPushSubscribed(!problem);
        onToast(problem ?? 'Notifications are on');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not change that. Try again.');
    } finally {
      setPushBusy(false);
    }
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = newTokenLabel.trim();
    if (!label) return;
    try {
      const res = await api.createToken(label, ['shortcuts:ask']);
      setCreatedTokenSecret(res.token);
      setNewTokenLabel('');
      await loadTokens();
      onToast('Key made. Copy it now.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not make a key. Try again.');
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="settings-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="settings-sheet-title" className="sheet-title">
          Settings
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <TabStrip
          label="Settings sections"
          className="settings-tabs"
          tabs={TABS}
          value={tab}
          onChange={setTab}
        />

        {tab === 'general' && (
          <>
            {/* Theme Preference */}
            <div className="settings-card">
              <span className="field-label">Appearance</span>
              <div className="segmented-control" role="group" aria-label="Appearance">
                {(['system', 'dark', 'light'] as ThemePref[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={themePref === p}
                    className={themePref === p ? 'segmented-btn active' : 'segmented-btn'}
                    onClick={() => onChangeTheme(p)}
                  >
                    {THEME_LABELS[p]}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-card">
              <div className="settings-row">
                <div className="row-text">
                  <div className="option-card-title">Your AIs</div>
                  <div className="option-card-desc">What each may use, how full it is, what it remembers</div>
                </div>
                <button type="button" className="btn-secondary" aria-label="Open Your AIs" onClick={onOpenAis}>
                  Open
                </button>
              </div>
            </div>

            {/* Web Push */}
            <div className="settings-card">
              <div className="settings-row">
                <div>
                  <div className="option-card-title">Notifications</div>
                  <div className="option-card-desc">
                    {pushSupported
                      ? 'They only say that something is ready, never what you asked or what the answer was.'
                      : 'This browser cannot show them. On an iPhone, add AI-Collab to the Home Screen first.'}
                  </div>
                </div>
                <button
                  type="button"
                  className={pushSubscribed ? 'btn-secondary' : 'btn-primary'}
                  disabled={!pushSupported || pushBusy}
                  aria-label={pushSubscribed ? 'Turn off notifications' : 'Turn on notifications'}
                  onClick={() => void handleTogglePush()}
                >
                  {pushSubscribed ? 'Turn off' : 'Turn on'}
                </button>
              </div>
              {pushSubscribed && (
                <div>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() =>
                      void api
                        .sendTestPush()
                        .then(() => onToast('Sent. It should arrive in a moment.'))
                        .catch((err) =>
                          onToast(err instanceof Error ? err.message : 'Could not send it. Try again.')
                        )
                    }
                  >
                    Send a test
                  </button>
                </div>
              )}
            </div>

            <div className="turn-followups">
              <ConfirmButton
                className="btn-danger"
                label="Sign out"
                confirmLabel="Tap again to sign out"
                onConfirm={() => void onSignOut()}
              />
            </div>
            <PausesTasks count={tasksFromHere} where="here" />
          </>
        )}

        {tab === 'devices' && (
          <>
            <div className="settings-card">
              <div className="settings-row">
                <div>
                  <div className="option-card-title">Use it on your phone</div>
                  <div className="option-card-desc">
                    Makes a QR code and a PIN. They work once, for five minutes.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={loadingQr}
                  onClick={() => void handleGenerateQr()}
                >
                  {loadingQr ? 'One moment…' : 'Make a code'}
                </button>
              </div>

              {pairingOffer && qrDataUrl && (
                <div className="qr-preview-box">
                  {/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(pairingOffer.qrUrl) ? (
                    <span className="option-card-desc" role="status">
                      Your phone cannot connect yet. First fill in AI_COLLAB_PUBLIC_URL in the file .env
                      (npm run doctor shows the right line), restart AI-Collab, and make a new code. The
                      PIN below is for a browser on this Mac.
                    </span>
                  ) : (
                    <img
                      src={qrDataUrl}
                      alt="QR code to scan with your phone"
                      className="qr-preview-img"
                    />
                  )}
                  <div className="pin-display">{pairingOffer.pin}</div>
                  <span className="option-card-desc">
                    Works until{' '}
                    {new Date(pairingOffer.expiresAt).toLocaleTimeString([], {
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
              )}
            </div>

            <div className="settings-card">
              <div className="settings-row">
                <span className="option-card-title">
                  Connected devices{sessions && ` (${sessions.length})`}
                </span>
                {sessions && sessions.length > 0 && (
                  <ConfirmButton
                    className="pill-btn"
                    label="Sign out all"
                    confirmLabel="Tap again to sign out all"
                    onConfirm={() =>
                      void api
                        .revokeAllSessions()
                        .then(() => {
                          onToast('All devices are signed out');
                          void loadDevices();
                        })
                        .catch(() => onToast(NOT_CHANGED))
                    }
                  />
                )}
              </div>

              {!sessions ? (
                <ListNotThere failed={sessionsFailed} onRetry={() => void loadDevices()} />
              ) : sessions.length === 0 ? (
                <span className="option-card-desc">No device is connected.</span>
              ) : (
                sessions.map((s) => (
                  <div key={s.id} className="settings-row">
                    <div>
                      <div className="option-card-title">
                        {s.deviceLabel} {s.current ? '(This device)' : ''}
                      </div>
                      <div className="option-card-desc">
                        Active {formatRelativeTime(s.lastSeenAt)}
                        {s.tailscaleLogin ? ` · ${s.tailscaleLogin}` : ''}
                      </div>
                      <PausesTasks count={s.tasks} where="there" />
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Sign out ${s.deviceLabel}`}
                      onClick={() =>
                        void api
                          .revokeSession(s.id)
                          .then(() => {
                            onToast('Signed out');
                            void loadDevices();
                          })
                          .catch(() => onToast(NOT_CHANGED))
                      }
                    >
                      <TrashIcon />
                    </button>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {tab === 'tokens' && (
          <>
            <div className="settings-card">
              <div className="option-card-title">Ask from the Shortcuts app</div>
              <div className="option-card-desc">
                Make a key for an iPhone shortcut or the Action button. With it a shortcut can ask a
                question, and nothing else.
              </div>

              <form onSubmit={handleCreateToken} className="drawer-new-row">
                <input
                  type="text"
                  className="field-input"
                  aria-label="Name for the new key"
                  placeholder="For example: Action button"
                  maxLength={60}
                  value={newTokenLabel}
                  onChange={(e) => setNewTokenLabel(e.target.value)}
                  required
                />
                <button type="submit" className="btn-primary">
                  Make a key
                </button>
              </form>

              {createdTokenSecret && (
                <div className="field-group">
                  <span className="field-label">Your new key. It is shown only once.</span>
                  <div className="token-secret-box">{createdTokenSecret}</div>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() =>
                      void navigator.clipboard
                        ?.writeText(createdTokenSecret)
                        .then(() => onToast('Copied'))
                    }
                  >
                    <CopyIcon />
                    Copy the key
                  </button>
                </div>
              )}
            </div>

            <div className="settings-card">
              <span className="option-card-title">Keys{tokens && ` (${tokens.length})`}</span>
              {!tokens ? (
                <ListNotThere failed={tokensFailed} onRetry={() => void loadTokens()} />
              ) : tokens.length === 0 ? (
                <span className="option-card-desc">There are no keys yet.</span>
              ) : (
                tokens.map((t) => (
                  <div key={t.id} className="settings-row">
                    <div>
                      <div className="option-card-title">{t.label}</div>
                      <div className="option-card-desc">
                        {t.lastUsedAt
                          ? `Last used ${formatRelativeTime(t.lastUsedAt)}`
                          : 'Never used'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Delete ${t.label}`}
                      onClick={() =>
                        void api
                          .revokeToken(t.id)
                          .then(() => {
                            onToast('Deleted. Shortcuts with this key no longer work.');
                            void loadTokens();
                          })
                          .catch(() => onToast(NOT_CHANGED))
                      }
                    >
                      <TrashIcon />
                    </button>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
