import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttachmentInput,
  ProviderHealth,
  ProviderId,
  QualityTier,
  RunMode,
  RunRecord,
} from '../../shared/types.js';
import { AGENT_META, MODE_LABELS, isRunActive } from '../lib/format.js';
import { resizeImageFile } from '../lib/image-resize.js';
import { CloseIcon, PhotoIcon, SendIcon, SlidersIcon, StopIcon } from './Icons.js';

interface PendingAttachment {
  id: string;
  attachment: AttachmentInput;
  previewUrl: string;
}

interface ComposerProps {
  threadId: string | null;
  draft: string;
  mode: RunMode;
  quality: QualityTier;
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  activeRun: RunRecord | null;
  sending: boolean;
  onDraftChange: (value: string) => void;
  onOpenModeSheet: () => void;
  onSend: (prompt: string, attachments: AttachmentInput[]) => Promise<void>;
  onSteer: (text: string) => Promise<void>;
  onStopRun: () => void;
  onToast: (msg: string) => void;
}

function isCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

export function Composer({
  draft,
  mode,
  quality,
  selectedAgents,
  providers,
  activeRun,
  sending,
  onDraftChange,
  onOpenModeSheet,
  onSend,
  onSteer,
  onStopRun,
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

  // Auto-grow textarea cleanly without inline style attrs in JSX
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.rows = 1;
    const lineCount = Math.min(6, Math.max(1, currentValue.split('\n').length));
    el.rows = lineCount;
  }, [currentValue]);

  const textOnlyAgents = useMemo(() => {
    if (attachments.length === 0) return [];
    const healthMap = new Map(providers.map((p) => [p.provider, p]));
    return selectedAgents.filter((id) => {
      const h = healthMap.get(id);
      return h && !h.capabilities.supportsImages;
    });
  }, [attachments.length, providers, selectedAgents]);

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

  const handleSubmit = async () => {
    if (running) {
      if (pausedOnError) return;
      const cleaned = steerText.trim();
      if (!cleaned || submittingSteer) return;
      setSubmittingSteer(true);
      try {
        await onSteer(cleaned);
        setSteerText('');
      } finally {
        setSubmittingSteer(false);
      }
      return;
    }

    const cleaned = draft.trim();
    if (!cleaned || sending) return;
    const attPayload = attachments.map((a) => a.attachment);
    await onSend(cleaned, attPayload);
    setAttachments([]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // On touch devices (pointer: coarse), Enter ALWAYS inserts newline so voice dictation never auto-submits
    if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const modeShort = MODE_LABELS[mode].short;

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
                className="icon-btn icon-btn-sm"
                aria-label={`Remove ${att.attachment.filename}`}
                onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
              >
                <CloseIcon size={14} />
              </button>
            </div>
          ))}
          {textOnlyAgents.length > 0 && (
            <div className="attachment-warning" role="status">
              Note: {textOnlyAgents.map((id) => AGENT_META[id].name).join(', ')} CLI is text-only
              and will ignore images.
            </div>
          )}
        </div>
      )}

      <div className="composer-row">
        {!running && (
          <>
            <button
              type="button"
              className="mode-pill-btn"
              onClick={onOpenModeSheet}
              aria-label={`Mode: ${MODE_LABELS[mode].label}, Quality: ${quality}`}
            >
              <SlidersIcon size={15} />
              <span>{modeShort}</span>
              {quality === 'deep' && <span className="role-pill">Deep</span>}
            </button>

            <button
              type="button"
              className="icon-btn"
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
              onChange={handleFileChange}
            />
          </>
        )}

        <div className="composer-input-wrap">
          <textarea
            ref={textareaRef}
            rows={1}
            className="composer-textarea"
            aria-label={running ? 'Steer active run' : 'Message prompt'}
            placeholder={
              running
                ? pausedOnError
                  ? 'Run paused — Retry, Skip, or Stop'
                  : activeRun?.mode === 'council'
                    ? 'Steer Round 2 (optional)...'
                    : 'Queue steer note...'
                : `Ask ${selectedAgents.length > 0 ? selectedAgents.map((id) => AGENT_META[id].shortName).join(', ') : 'agents'}…`
            }
            value={currentValue}
            disabled={pausedOnError}
            onChange={(e) =>
              running ? setSteerText(e.target.value) : onDraftChange(e.target.value)
            }
            onKeyDown={handleKeyDown}
          />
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
        </div>

        {running ? (
          <>
            <button
              type="button"
              className="composer-send-btn"
              disabled={pausedOnError || !steerText.trim() || submittingSteer}
              onClick={() => void handleSubmit()}
            >
              Queue Steer
            </button>
            <button
              type="button"
              className="composer-stop-btn"
              onClick={onStopRun}
              aria-label="Stop active run"
            >
              <StopIcon size={14} />
              Stop
            </button>
          </>
        ) : (
          <button
            type="button"
            className="composer-send-btn"
            disabled={!draft.trim() || sending || selectedAgents.length === 0}
            onClick={() => void handleSubmit()}
            aria-label="Send prompt"
          >
            <SendIcon size={16} />
            <span className="desktop-only">Send</span>
          </button>
        )}
      </div>
    </div>
  );
}
