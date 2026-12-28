import { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import type { AccessLimitPatch, AccessOverview } from '../../shared/access.js';
import { getLoginCommand } from '../../shared/errors.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import {
  api,
  type AutomationTokenItem,
  type PairingOfferResponse,
  type SessionItem,
} from '../lib/api.js';
import {
  AGENT_META,
  formatRelativeTime,
  getProviderChipBadge,
  isSetUp,
  listAvailableAgents,
} from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { AccessSettings } from './AccessSettings.js';
import { AgentMark } from './AgentMark.js';
import { CloseIcon, CopyIcon, TrashIcon } from './Icons.js';
import { ProviderReconnect } from './ProviderReconnect.js';
import { UsageCard } from './UsageCard.js';

export type ThemePref = 'system' | 'dark' | 'light';
export type SettingsTab = 'general' | 'access' | 'devices' | 'tokens';

const TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'access', label: 'Access' },
  { id: 'devices', label: 'Phone & Devices' },
  { id: 'tokens', label: 'Shortcuts' },
];

interface SettingsSheetProps {
  open: boolean;
  initialTab: SettingsTab;
  activeThreadId: string | null;
  providers: ProviderHealth[];
  access?: AccessOverview | null;
  accessFailed?: boolean;
  usage?: UsageOverview | null;
  themePref: ThemePref;
  onChangeAccessLimit?: (provider: ProviderId, patch: AccessLimitPatch) => Promise<void>;
  onReloadAccess?: () => void;
  onRefreshUsage?: () => Promise<void>;
  onChangeTheme: (pref: ThemePref) => void;
  onRefreshHealth: () => Promise<void>;
  onReconnectProvider: (provider: ProviderId) => Promise<void>;
  onSignOut: () => Promise<void>;
  onClose: () => void;
  onToast: (msg: string) => void;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function SettingsSheet({
  open,
  initialTab,
  activeThreadId,
  providers,
  access = null,
  accessFailed = false,
  usage = null,
  themePref,
  onChangeAccessLimit = async () => {},
  onReloadAccess = () => {},
  onRefreshUsage = async () => {},
  onChangeTheme,
  onRefreshHealth,
  onReconnectProvider,
  onSignOut,
  onClose,
  onToast,
}: SettingsSheetProps) {
  const dialogRef = useSheet(open);
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  // Devices & QR Pairing
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [pairingOffer, setPairingOffer] = useState<PairingOfferResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [loadingQr, setLoadingQr] = useState(false);

  // Automation Tokens
  const [tokens, setTokens] = useState<AutomationTokenItem[]>([]);
  const [newTokenLabel, setNewTokenLabel] = useState('');
  const [createdTokenSecret, setCreatedTokenSecret] = useState<string | null>(null);

  // Web Push
  const [pushSupported, setPushSupported] = useState(false);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, open]);

  const loadDevices = useCallback(async () => {
    try {
      const list = await api.listSessions();
      setSessions(list);
    } catch {
      // Ignore in dev-no-auth
    }
  }, []);

  const loadTokens = useCallback(async () => {
    try {
      const list = await api.listTokens();
      setTokens(list);
    } catch {
      // Ignore
    }
  }, []);

  const checkPushStatus = useCallback(async () => {
    if (
      typeof window === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !('PushManager' in window)
    ) {
      setPushSupported(false);
      return;
    }
    setPushSupported(true);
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
    if (tab === 'devices') void loadDevices();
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
      onToast(err instanceof Error ? err.message : 'Failed to create pairing QR');
    } finally {
      setLoadingQr(false);
    }
  };

  const handleTogglePush = async () => {
    if (!pushSupported || pushBusy) return;
    setPushBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      if (pushSubscribed) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api.unsubscribePush(sub.endpoint);
          await sub.unsubscribe();
        }
        setPushSubscribed(false);
        onToast('Push notifications disabled');
      } else {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          onToast('Notification permission denied');
          return;
        }
        const { publicKey, enabled } = await api.getPushVapidKey();
        if (!enabled || !publicKey) {
          onToast('Web Push VAPID key not configured on Mac server');
          return;
        }
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        await api.subscribePush(sub.toJSON());
        setPushSubscribed(true);
        onToast('Push notifications enabled');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update Push subscription');
    } finally {
      setPushBusy(false);
    }
  };

  const handleExportMarkdown = async () => {
    if (!activeThreadId) {
      onToast('Open a thread first to export');
      return;
    }
    try {
      const md = await api.exportThreadMarkdown(activeThreadId);
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ai-collab-${activeThreadId.slice(0, 8)}.md`;
      a.click();
      URL.revokeObjectURL(url);
      onToast('Thread exported as Markdown');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Export failed');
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
      onToast('Automation token created — copy it now');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create token');
    }
  };

  const available = listAvailableAgents(providers);
  const setUp = providers.filter(isSetUp);
  const notSetUp = providers.filter((h) => !isSetUp(h));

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
        <div
          className="segmented-control settings-tabs"
          role="tablist"
          aria-label="Settings sections"
        >
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? 'segmented-btn active' : 'segmented-btn'}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'access' && (
          <AccessSettings
            overview={access}
            loadFailed={accessFailed}
            agents={available}
            onChangeLimit={onChangeAccessLimit}
            onRetry={onReloadAccess}
          />
        )}

        {tab === 'general' && (
          <>
            {/* Theme Preference */}
            <div className="settings-card">
              <span className="field-label">Appearance</span>
              <div className="segmented-control">
                {(['system', 'dark', 'light'] as ThemePref[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={themePref === p ? 'segmented-btn active' : 'segmented-btn'}
                    onClick={() => onChangeTheme(p)}
                  >
                    {p.charAt(0).toUpperCase() + p.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            {/* Web Push */}
            <div className="settings-card">
              <div className="settings-row">
                <div>
                  <div className="option-card-title">Lock-Screen-Safe Push Alerts</div>
                  <div className="option-card-desc">
                    Generic status alerts only — zero prompt or response text.
                  </div>
                </div>
                <button
                  type="button"
                  className={pushSubscribed ? 'btn-secondary' : 'btn-primary'}
                  disabled={!pushSupported || pushBusy}
                  onClick={() => void handleTogglePush()}
                >
                  {pushSubscribed ? 'Disable' : 'Enable Push'}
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
                        .then(() => onToast('Test push sent'))
                        .catch((err) =>
                          onToast(err instanceof Error ? err.message : 'Test push failed')
                        )
                    }
                  >
                    Send Test Notification
                  </button>
                </div>
              )}
            </div>

            {/* Agent Health */}
            <div className="settings-card">
              <div className="settings-row">
                <span className="option-card-title">Agent Status</span>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void onRefreshHealth().then(() => onToast('Health refreshed'))}
                >
                  Refresh
                </button>
              </div>
              {setUp.map((h) => {
                const badge = getProviderChipBadge(h);
                return (
                  <div key={h.provider} className="settings-row">
                    <span className="agent-status-name">
                      <AgentMark agentId={h.provider} />
                      <strong>{AGENT_META[h.provider].name}</strong>
                      <span className="option-card-desc">{h.transport}</span>
                    </span>
                    <span className="role-pill">
                      {badge.badgeText ?? (h.ready ? 'Ready' : 'Offline')}
                    </span>
                    {h.detail && h.transport !== 'mock' && (
                      <span className="option-card-desc">{h.detail}</span>
                    )}
                  </div>
                );
              })}
              <ProviderReconnect providers={providers} onReconnect={onReconnectProvider} />

              {notSetUp.length > 0 && (
                <div className="not-set-up">
                  <h4>Not set up</h4>
                  {notSetUp.map((h) => (
                    <div key={h.provider} className="not-set-up-row">
                      <span>{AGENT_META[h.provider].name}</span>
                      <span className="option-card-desc">
                        To add it, install <code>{AGENT_META[h.provider].cliName}</code> on the Mac
                        and run <code>{getLoginCommand(h.provider)}</code>.
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {usage && <UsageCard usage={usage} agents={available} onRefresh={onRefreshUsage} />}

            {/* Export & Logout */}
            <div className="turn-followups">
              <button
                type="button"
                className="btn-secondary"
                disabled={!activeThreadId}
                onClick={() => void handleExportMarkdown()}
              >
                Export Thread (.md)
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void onSignOut()}
              >
                Sign Out &amp; Wipe Cache
              </button>
            </div>
          </>
        )}

        {tab === 'devices' && (
          <>
            <div className="settings-card">
              <div className="settings-row">
                <div>
                  <div className="option-card-title">Continue on Phone</div>
                  <div className="option-card-desc">
                    Generate a 5-minute single-use QR code &amp; 6-digit PIN.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={loadingQr}
                  onClick={() => void handleGenerateQr()}
                >
                  {loadingQr ? 'Generating…' : 'Generate QR / PIN'}
                </button>
              </div>

              {pairingOffer && qrDataUrl && (
                <div className="qr-preview-box">
                  <img
                    src={qrDataUrl}
                    alt="Scan to pair phone with AI-Collab"
                    className="qr-preview-img"
                  />
                  <div className="pin-display">{pairingOffer.pin}</div>
                  <span className="option-card-desc">
                    Expires {new Date(pairingOffer.expiresAt).toLocaleTimeString()}
                  </span>
                </div>
              )}
            </div>

            <div className="settings-card">
              <div className="settings-row">
                <span className="option-card-title">Paired Devices ({sessions.length})</span>
                {sessions.length > 0 && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() =>
                      void api.revokeAllSessions().then(() => {
                        onToast('All sessions revoked');
                        void loadDevices();
                      })
                    }
                  >
                    Revoke All
                  </button>
                )}
              </div>

              {sessions.length === 0 ? (
                <span className="option-card-desc">No active paired sessions found.</span>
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
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Revoke ${s.deviceLabel}`}
                      onClick={() =>
                        void api.revokeSession(s.id).then(() => {
                          onToast('Session revoked');
                          void loadDevices();
                        })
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
              <div className="option-card-title">iOS Action Button / Shortcuts Tokens</div>
              <div className="option-card-desc">
                Scoped exclusively to <code>POST /api/shortcuts/ask</code> (thread/run creation
                only — never admin, export, or revocation).
              </div>

              <form onSubmit={handleCreateToken} className="drawer-new-row">
                <input
                  type="text"
                  className="field-input"
                  placeholder="e.g. iPhone Action Button"
                  maxLength={60}
                  value={newTokenLabel}
                  onChange={(e) => setNewTokenLabel(e.target.value)}
                  required
                />
                <button type="submit" className="btn-primary">
                  Create
                </button>
              </form>

              {createdTokenSecret && (
                <div className="field-group">
                  <span className="field-label">Copy Token (shown once)</span>
                  <div className="token-secret-box">{createdTokenSecret}</div>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() =>
                      void navigator.clipboard
                        ?.writeText(createdTokenSecret)
                        .then(() => onToast('Token copied'))
                    }
                  >
                    <CopyIcon />
                    Copy Bearer Token
                  </button>
                </div>
              )}
            </div>

            <div className="settings-card">
              <span className="option-card-title">Active Tokens ({tokens.length})</span>
              {tokens.length === 0 ? (
                <span className="option-card-desc">No automation tokens created yet.</span>
              ) : (
                tokens.map((t) => (
                  <div key={t.id} className="settings-row">
                    <div>
                      <div className="option-card-title">{t.label}</div>
                      <div className="option-card-desc">
                        {t.scopes.join(', ')} ·{' '}
                        {t.lastUsedAt
                          ? `Last used ${formatRelativeTime(t.lastUsedAt)}`
                          : 'Never used'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Revoke ${t.label}`}
                      onClick={() =>
                        void api.revokeToken(t.id).then(() => {
                          onToast('Token revoked');
                          void loadTokens();
                        })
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
