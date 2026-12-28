import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  AttachmentInput,
  ProviderHealth,
  ProviderId,
  QualityTier,
  RunRecord,
} from '../../shared/types.js';
import {
  AGENT_META,
  composerPillLabel,
  isRunActive,
  joinNames,
  listAvailableAgents,
  listReadyProviders,
  noReadyProviders,
  type ComposerIntent,
} from '../lib/format.js';
import { resizeImageFile } from '../lib/image-resize.js';
import { CloseIcon, PhotoIcon, SendIcon, StopIcon } from './Icons.js';
import { ProviderReconnect } from './ProviderReconnect.js';

interface PendingAttachment {
  id: string;
  attachment: AttachmentInput;
  previewUrl: string;
}

interface ComposerProps {
  threadId: string | null;
  draft: string;
  intent: ComposerIntent;
  quality: QualityTier;
  /** The agents that may answer the next message. */
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  activeRun: RunRecord | null;
  sending: boolean;
  /** Shows and changes what agents may use in this conversation. */
  accessControl?: ReactNode;
  onDraftChange: (value: string) => void;
  onOpenModeSheet: () => void;
  onSend: (prompt: string, attachments: AttachmentInput[]) => Promise<boolean>;
  onSteer: (text: string) => Promise<boolean>;
  onStopRun: () => void;
  onReconnectProvider: (provider: ProviderId) => Promise<void>;
  onToast: (msg: string) => void;
}

function isCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

function steerPlaceholder(run: RunRecord | null, pausedOnError: boolean): string {
  if (pausedOnError) return 'Paused. Choose what to do above.';
  if (run?.mode === 'collaborate') return 'Add a note for the team…';
  if (run?.mode === 'council' || run?.mode === 'relay') return 'Add a note for the next step…';
  return 'Add a note for next time…';
}

export function Composer({
  threadId,
  draft,
  intent,
  quality,
  selectedAgents,
  providers,
  activeRun,
  sending,
  accessControl,
  onDraftChange,
  onOpenModeSheet,
  onSend,
  onSteer,
  onStopRun,
  onReconnectProvider,
  onToast,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [steerText, setSteerText] = useState('');
  const [submittingSteer, setSubmittingSteer] = useState(false);

  const running = isRunActive(activeRun?.status);
  const pausedOnError = activeRun?.status === 'paused_on_error';
  const currentValue = running ? steerText : draft;
  const pillLabel = composerPillLabel({ intent, providers, selectedAgents });
  const readyAgents = listReadyProviders(providers);
  const noneReady = noReadyProviders(providers);
  const agentNames = joinNames(
    listAvailableAgents(providers).map((id) => AGENT_META[id].name),
    'or'
  );
  const noneReadyText = agentNames
    ? `No providers are ready. Reconnect ${agentNames}, then try again.`
    : 'No providers are ready. Set one up on your Mac, then try again.';

  // Pictures and notes belong to the conversation they were written in. While the first message of
  // a new one is on its way the conversation only gets its name.
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  useEffect(() => {
    if (sendingRef.current) return;
    setAttachments([]);
    setSteerText('');
  }, [threadId]);

  // A note that was not sent before the answer was ready becomes the next message.
  useEffect(() => {
    if (running || !steerText.trim() || draft.trim()) return;
    onDraftChange(steerText);
    setSteerText('');
  }, [running, steerText, draft, onDraftChange]);

  // As tall as its text. The stylesheet stops it at a share of the visible height.
  useLayoutEffect(() => {
    const fit = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [currentValue]);

  const textOnlyAgents = useMemo(() => {
    if (attachments.length === 0) return [];
    const healthMap = new Map(providers.map((p) => [p.provider, p]));
    return selectedAgents.filter((id) => {
      const h = healthMap.get(id);
      return h && !h.capabilities.supportsImages;
    });
  }, [attachments.length, selectedAgents, providers]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    const remaining = Math.max(0, 3 - attachments.length);
    const batch = files.slice(0, remaining);

    for (const file of batch) {
      try {
        const resized = await resizeImageFile(file);
        setAttachments((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            attachment: resized.attachment,
            previewUrl: resized.previewUrl,
          },
        ]);
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Could not attach image.');
      }
    }
  };

  const canSend =
    Boolean(draft.trim()) &&
    !sending &&
    !noneReady &&
    (intent === 'auto' || intent === 'team' || selectedAgents.length > 0);

  const handleSubmit = async () => {
    if (running) {
      if (pausedOnError) return;
      const cleaned = steerText.trim();
      if (!cleaned || submittingSteer) return;
      setSubmittingSteer(true);
      try {
        if (await onSteer(cleaned)) setSteerText('');
      } finally {
        setSubmittingSteer(false);
      }
      return;
    }

    const cleaned = draft.trim();
    if (!cleaned || sending) return;
    if (noneReady) {
      onToast(noneReadyText);
      return;
    }
    const attPayload = attachments.map((a) => a.attachment);
    const sent = await onSend(cleaned, attPayload);
    if (sent) setAttachments([]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const idlePlaceholder =
    intent === 'auto' || intent === 'team' || selectedAgents.length === 0
      ? 'Ask anything…'
      : selectedAgents.length > 2
        ? `Ask ${selectedAgents.length} agents…`
        : `Ask ${joinNames(selectedAgents.map((id) => AGENT_META[id].name), 'and')}…`;

  return (
    <div className="field-group">
      {!running && attachments.length > 0 && (
        <div className="composer-attachments">
          {attachments.map((att) => (
            <div key={att.id} className="attachment-chip">
              <img src={att.previewUrl} alt={att.attachment.filename} className="attachment-thumb" />
              <span>{att.attachment.filename.slice(0, 18)}</span>
              <button
                type="button"
                className="icon-btn attachment-remove-btn"
                aria-label={`Remove ${att.attachment.filename}`}
                onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
              >
                <CloseIcon size={14} />
              </button>
            </div>
          ))}
          {textOnlyAgents.length > 0 && (
            <div className="attachment-warning" role="status">
              {joinNames(textOnlyAgents.map((id) => AGENT_META[id].name), 'and')} cannot see
              pictures and will only read your text.
            </div>
          )}
        </div>
      )}

      {!running && noneReady && (
        <div className="attachment-warning composer-provider-warning" role="status">
          {noneReadyText}
          <ProviderReconnect providers={providers} onReconnect={onReconnectProvider} />
        </div>
      )}

      <div className="composer-box">
        <textarea
          ref={textareaRef}
          rows={1}
          className="composer-textarea"
          aria-label={running ? 'Note for the agents' : 'Message prompt'}
          placeholder={running ? steerPlaceholder(activeRun, pausedOnError) : idlePlaceholder}
          value={currentValue}
          disabled={pausedOnError}
          onChange={(e) => (running ? setSteerText(e.target.value) : onDraftChange(e.target.value))}
          onKeyDown={handleKeyDown}
        />

        <div className="composer-toolbar">
          <div className="composer-choices">
            {!running && (
              <button
                type="button"
                className="mode-pill-btn"
                onClick={onOpenModeSheet}
                aria-haspopup="dialog"
                aria-label={`Mode: ${pillLabel}, Quality: ${quality}`}
              >
                <span className="mode-pill-label">{pillLabel}</span>
                {quality === 'deep' && <span className="role-pill">Deep</span>}
                <span aria-hidden="true">▾</span>
              </button>
            )}
            {accessControl}
          </div>

          <div className="composer-buttons">
            {currentValue.length > 0 && (
              <button
                type="button"
                className="composer-clear-btn"
                aria-label="Clear text"
                onClick={() => (running ? setSteerText('') : onDraftChange(''))}
              >
                <CloseIcon size={16} />
              </button>
            )}

            {running ? (
              <>
                <button
                  type="button"
                  className="composer-send-btn composer-steer-btn"
                  disabled={pausedOnError || !steerText.trim() || submittingSteer}
                  onClick={() => void handleSubmit()}
                  aria-label="Send note"
                >
                  <SendIcon size={16} />
                  <span className="desktop-only">Send note</span>
                </button>
                <button
                  type="button"
                  className="composer-stop-btn"
                  onClick={onStopRun}
                  aria-label="Stop the answer"
                >
                  <StopIcon size={14} />
                  <span className="desktop-only">Stop</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="icon-btn composer-photo-btn"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Attach photo or screenshot"
                  title="Attach photo or screenshot"
                  disabled={attachments.length >= 3}
                >
                  <PhotoIcon />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden-file-input"
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={handleFileChange}
                />
                <button
                  type="button"
                  className="composer-send-btn"
                  disabled={!canSend}
                  onClick={() => void handleSubmit()}
                  aria-label="Send prompt"
                >
                  <SendIcon size={16} />
                  <span className="desktop-only">Send</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
