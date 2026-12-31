import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type {
  AttachmentInput,
  ProviderHealth,
  ProviderId,
  QualityTier,
  RunRecord,
} from '../../shared/types.js';
import { MACHINE_LIMITS, type GivenFile } from '../../shared/machines.js';
import type { WaitsFor } from '../../shared/waiting.js';
import type { BoxFile } from '../lib/again.js';
import {
  isTextFile,
  isTextFileName,
  MAX_FILE_TEXT_BYTES,
  MAX_TEXT_FILES,
  TEXT_FILE_ACCEPT,
} from '../../shared/text-files.js';
import {
  composerPillLabel,
  isRunActive,
  isSetUp,
  joinNames,
  noReadyProviders,
  type ComposerIntent,
} from '../lib/format.js';
import { agentName } from '../../shared/wording.js';
import { resizeImageFile } from '../lib/image-resize.js';
import { AIS_COMMAND, linkedViews, sayNobodyReady } from '../lib/linked.js';
import { formatSize } from '../lib/machines.js';
import { isPdf } from '../lib/pdf-files.js';
import { usePendingPdfs, type ChangePdf, type PdfPart, type PendingPdf } from '../lib/pending-pdfs.js';
import { pictureNote, whoCanLook } from '../lib/pictures.js';
import { readTextFile, withPlainName } from '../lib/text-files.js';
import { describeReturn } from '../lib/waiting.js';
import { hasLaterStep } from '../lib/workflows.js';
import { ClockIcon, CloseIcon, FileIcon, PaperclipIcon, SendIcon, StopIcon } from './Icons.js';
import { PdfCard } from './PdfCard.js';
import { ProviderReconnect } from './ProviderReconnect.js';
import { WithCode } from './WithCode.js';
import { CommandLine } from './connections/CommandLine.js';

/** Only a picture has a preview. */
interface PendingAttachment extends PdfPart {
  id: string;
}

/** A file for the workspace, on this device or on the Mac already. It goes there as it is, and nothing here looks into it. */
export type ForWorkspace = File | GivenFile;
interface PendingGiven {
  id: string;
  file: ForWorkspace;
}

/**
 * Where a file goes that is added now. `goes_in`: into the workspace. `not_asked`: a workspace is on, but the next question does
 * not use it. `loading`: the conversation is not here yet, so nobody knows. A file waits until then.
 */
export type BoxWorkspace = 'off' | 'not_asked' | 'goes_in' | 'loading';

/** A message that goes into the box again, in place of what is there. */
export interface PutBack {
  threadId: string | null;
  text: string;
  files: BoxFile[];
  given?: GivenFile[];
}

/** Why files that were added for the workspace cannot be sent now. */
const whyNotIn = (workspace: BoxWorkspace): string =>
  `These files can only go into the workspace. ${workspace === 'off' ? 'Switch it on, or take them out.' : 'To use it, ask one AI that may, or a Relay.'}`;

const bytesOf = (file: ForWorkspace): number => (file instanceof File ? file.size : file.bytes);

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/** What was added to a conversation but not sent yet. */
interface Unsent {
  attachments: PendingAttachment[];
  pdfs: PendingPdf[];
  given: PendingGiven[];
  steerText: string;
}

const NOTHING_UNSENT: Unsent = { attachments: [], pdfs: [], given: [], steerText: '' };
const MAX_PICTURES = 3;
/** Three rows on a phone. */
const MANY_GIVEN = 6;
const { filesInMessage: MAX_GIVEN, fileInBytes: MAX_GIVEN_BYTES } = MACHINE_LIMITS;

interface ComposerProps {
  threadId: string | null;
  /** The conversation that the last message from an empty screen created. */
  createdThreadId: string | null;
  /** A conversation that was deleted. What waits in it goes into the next one that is created. */
  goneThreadId?: string | null;
  draft: string;
  putBack?: PutBack | null;
  onPutBackDone?: () => void;
  intent: ComposerIntent;
  /** The next message begins a workflow, whatever is chosen here for the others. */
  hasWorkflow?: boolean;
  /** The saved team that is chosen here. */
  teamName?: string;
  /** What something from the library asks for, in place of "Ask anything…". */
  question?: string;
  /** The box takes the focus each time this grows. */
  focusCount?: number;
  /** What is in the box is sent each time this grows. */
  sendCount?: number;
  /** Why nothing can be sent with what is chosen. It stands above the box already. */
  obstacle?: string;
  /** Where the message goes and how long the answer takes, when a linked AI is asked. */
  note?: string | null;
  quality: QualityTier;
  /** The agents that may answer the next message. */
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  activeRun: RunRecord | null;
  /** Nothing is being written, but the next step of a workflow begins at once. */
  isBetweenSteps?: boolean;
  sending: boolean;
  /** Without a Mac that can answer: text can be written, but not sent. */
  readOnly?: boolean;
  /** Shows and changes what agents may use in this conversation. */
  accessControl?: ReactNode;
  workspace?: BoxWorkspace;
  onDraftChange: (value: string) => void;
  onOpenModeSheet: () => void;
  onSend: (prompt: string, attachments: AttachmentInput[], files: ForWorkspace[]) => Promise<boolean>;
  /** A file for the workspace was taken out again, and it may be on the Mac already. */
  onTakeBack?: (file: ForWorkspace) => void;
  onSteer: (text: string) => Promise<boolean>;
  /** The agents that this message could wait for, because they are at their limit. */
  agentsAtLimit?: ProviderId[];
  /** Leaves the message for later. Absent while one waits already. */
  onSendLater?: (
    text: string,
    attachments: AttachmentInput[],
    waitsFor: WaitsFor,
    files: ForWorkspace[]
  ) => Promise<boolean>;
  onStopRun: () => void;
  onReconnectProvider: (provider: ProviderId) => Promise<void>;
  onToast: (msg: string, opts?: { actionLabel?: string; onAction?: () => void }) => void;
}


function isCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

function askPlaceholder(intent: ComposerIntent, agents: ProviderId[]): string {
  if (intent === 'auto' || intent === 'team' || agents.length === 0) return 'Ask anything…';
  if (agents.length > 2) return `Ask ${agents.length} agents…`;
  return `Ask ${joinNames(agents.map((id) => agentName(id)), 'and')}…`;
}

function steerPlaceholder(run: RunRecord | null, pausedOnError: boolean): string {
  if (pausedOnError) return 'Paused. Choose what to do above.';
  if (run?.mode === 'collaborate') return 'Add a note for the team…';
  if (!run || run.mode === 'council' || run.mode === 'relay' || hasLaterStep(run)) return 'Add a note for the next step…';
  return 'Add a note for next time…';
}

export function Composer({
  threadId,
  goneThreadId = null,
  createdThreadId,
  draft,
  putBack,
  onPutBackDone,
  intent,
  hasWorkflow = false,
  teamName,
  question,
  focusCount = 0,
  sendCount = 0,
  obstacle,
  note,
  quality,
  selectedAgents,
  providers,
  activeRun,
  isBetweenSteps = false,
  sending,
  readOnly = false,
  accessControl,
  workspace = 'off',
  onDraftChange,
  onOpenModeSheet,
  onSend,
  onTakeBack,
  onSteer,
  agentsAtLimit = [],
  onSendLater,
  onStopRun,
  onReconnectProvider,
  onToast,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Pictures and notes belong to the conversation they were added to and wait there.
  const [unsent, setUnsent] = useState<Record<string, Unsent>>({});
  const place = threadId ?? 'new';
  const { attachments, pdfs, given, steerText } = unsent[place] ?? NOTHING_UNSENT;
  const change = useCallback((at: string, next: (before: Unsent) => Partial<Unsent>) => {
    setUnsent((prev) => {
      const before = prev[at] ?? NOTHING_UNSENT;
      return { ...prev, [at]: { ...before, ...next(before) } };
    });
  }, []);
  const setSteerText = useCallback(
    (text: string) => change(place, () => ({ steerText: text })),
    [change, place]
  );
  // A new conversation can move to a place of its own while a PDF is read, so all places are searched.
  const changePdf = useCallback<ChangePdf>((id, next) => {
    const parts = Array.isArray(next) ? next.map((part) => ({ ...part, id: newId() })) : null;
    const update = (was: Unsent): Unsent =>
      parts
        ? {
            ...was,
            pdfs: was.pdfs.filter((pdf) => pdf.id !== id),
            attachments: [...was.attachments, ...parts],
          }
        : { ...was, pdfs: was.pdfs.map((pdf) => (pdf.id === id ? { ...pdf, ...next } : pdf)) };
    setUnsent((prev) =>
      Object.fromEntries(
        Object.entries(prev).map(([at, was]) => [
          at,
          was.pdfs.some((pdf) => pdf.id === id) ? update(was) : was,
        ])
      )
    );
  }, []);
  const pendingPdfs = usePendingPdfs(changePdf, onToast);
  const [submittingSteer, setSubmittingSteer] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const running = isBetweenSteps || isRunActive(activeRun?.status);
  const pausedOnError = activeRun?.status === 'paused_on_error';
  const currentValue = running ? steerText : draft;
  const textFiles = attachments.map((a) => a.attachment).filter(isTextFile);
  const fileCount = textFiles.length + pdfs.length;
  const pictureCount =
    attachments.length - textFiles.length + pdfs.reduce((sum, pdf) => sum + pdf.pictures, 0);
  // Auto looks for somebody who can look at pictures. The steps of a workflow name who does them.
  const goesIn = workspace === 'goes_in' && !hasWorkflow;
  const picturesNote = pictureCount > 0 && !goesIn ? pictureNote(hasWorkflow ? 'parallel' : intent, selectedAgents, providers) : null;
  const longFiles =
    !goesIn &&
    textFiles.reduce((sum, file) => sum + file.sizeBytes, 0) > MAX_FILE_TEXT_BYTES;
  const isTeam = Boolean(teamName) && !hasWorkflow;
  const pillLabel = hasWorkflow ? 'Workflow' : (teamName ?? composerPillLabel({ intent, providers, selectedAgents }));
  // A name that the owner gave can be long.
  const hasOwnName = isTeam || linkedViews(providers).some(({ name }) => pillLabel.includes(name));
  const noneReady = noReadyProviders(providers);
  const nobodySetUp = noneReady && !providers.some((health) => isSetUp(health) || health.linked);

  // The first message creates the conversation. What was added to it moves there, whether or not the
  // message got through.
  const placeRef = useRef(place);
  const movedToRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const before = placeRef.current;
    placeRef.current = place;
    if (before !== 'new' && before !== goneThreadId) return;
    if (place !== createdThreadId || place === movedToRef.current) return;
    movedToRef.current = place;
    setUnsent(({ [before]: moved, ...rest }) => (moved ? { ...rest, [place]: moved } : rest));
  }, [place, createdThreadId, goneThreadId]);

  // A note that was not sent before the answer was ready becomes the next message.
  useEffect(() => {
    if (running || !steerText.trim() || draft.trim()) return;
    onDraftChange(steerText);
    setSteerText('');
  }, [running, steerText, draft, onDraftChange, setSteerText]);

  useEffect(() => {
    if (focusCount > 0) textareaRef.current?.focus();
  }, [focusCount]);

  useEffect(() => {
    if (!putBack || putBack.threadId !== threadId) return;
    const fill = (text: string, files: PendingAttachment[], forWorkspace: PendingGiven[] = []) => {
      if (running) setSteerText(text);
      else onDraftChange(text);
      change(place, () => ({ attachments: files, given: forWorkspace }));
    };
    fill(
      putBack.text,
      putBack.files.map((file) => ({ ...file, id: newId() })),
      putBack.given?.map((file) => ({ id: newId(), file }))
    );
    const wasThere = currentValue.trim() && currentValue.trim() !== putBack.text.trim();
    if (wasThere || attachments.length + given.length > 0) {
      onToast('What you had written was replaced.', {
        actionLabel: 'Undo',
        onAction: () => fill(currentValue, attachments, given),
      });
    }
    textareaRef.current?.focus();
    onPutBackDone?.();
    // Only for something new to put back: what is in the box changes with every letter.
  }, [putBack]);

  // As tall as its text, or as the question in its place. The stylesheet stops it at a share of the visible height.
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
  }, [currentValue, question]);

  /** Chosen before anybody knew where they go. */
  const [early, setEarly] = useState<{ place: string; files: File[] } | null>(null);
  const addFiles = async (files: File[]) => {
    if (files.length === 0) return;
    if (workspace === 'loading') {
      setEarly((before) => ({ place, files: [...(before?.place === place ? before.files : []), ...files] }));
      return;
    }
    if (goesIn) {
      const fitting = files.filter((file) => {
        if (file.size === 0) onToast(`"${file.name}" is empty.`);
        else if (file.size > MAX_GIVEN_BYTES) onToast(`"${file.name}" is too big. A file can have ${formatSize(MAX_GIVEN_BYTES)}.`);
        else return true;
        return false;
      });
      const added = fitting.slice(0, Math.max(0, MAX_GIVEN - given.length)).map((file) => ({ id: newId(), file }));
      if (added.length < fitting.length) onToast(`You can add up to ${MAX_GIVEN} files to a message.`);
      if (added.length > 0) change(place, (before) => ({ given: [...before.given, ...added] }));
      return;
    }

    const isPicture = (file: File) => file.type.startsWith('image/') && !isTextFileName(file.name);
    const pictures = files.filter(isPicture).slice(0, Math.max(0, MAX_PICTURES - pictureCount));
    const texts = files
      .filter((file) => !isPicture(file))
      .slice(0, Math.max(0, MAX_TEXT_FILES - fileCount));
    if (pictures.length + texts.length < files.length) {
      onToast(
        `You can add up to ${MAX_PICTURES} pictures and ${MAX_TEXT_FILES} other files to a message.`
      );
    }

    const added = texts.filter(isPdf).map(pendingPdfs.add);
    if (added.length > 0) change(place, (before) => ({ pdfs: [...before.pdfs, ...added] }));
    for (const file of [...pictures, ...texts.filter((text) => !isPdf(text))]) {
      try {
        const added = {
          id: newId(),
          ...(isPicture(file)
            ? await resizeImageFile(file)
            : { attachment: await readTextFile(file) }),
        };
        change(place, (before) => ({ attachments: [...before.attachments, added] }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : `"${file.name}" could not be added.`);
      }
    }
  };

  useEffect(() => {
    if (!early || workspace === 'loading') return;
    setEarly(null);
    if (early.place === place) void addFiles(early.files);
  }, [early, workspace, place]);

  const canSend =
    Boolean(draft.trim()) &&
    !sending &&
    !readOnly &&
    !noneReady &&
    !obstacle &&
    pdfs.length === 0 &&
    (goesIn || given.length === 0) &&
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
    if (!cleaned || sending || readOnly) return;
    if (noneReady) {
      onToast(sayNobodyReady(providers));
      return;
    }
    if (obstacle) {
      onToast(obstacle);
      return;
    }
    if (pdfs.length > 0) {
      onToast('A PDF is not ready yet. Wait for it, or take it out.');
      return;
    }
    if (!goesIn && given.length > 0) {
      onToast(whyNotIn(workspace));
      return;
    }
    const sent = await onSend(
      cleaned,
      attachments.map((a) => a.attachment),
      given.map(({ file }) => file)
    );
    if (sent) dropFiles(attachments, given);
  };

  useEffect(() => {
    if (sendCount > 0) void handleSubmit();
  }, [sendCount]);

  const dropFiles = (gone: PendingAttachment[], goneGiven: PendingGiven[]) =>
    setUnsent((prev) =>
      Object.fromEntries(
        Object.entries(prev).map(([at, was]) => [
          at,
          {
            ...was,
            attachments: was.attachments.filter((a) => !gone.includes(a)),
            given: was.given.filter((one) => !goneGiven.includes(one)),
          },
        ])
      )
    );

  const handleSendLater = async () => {
    if (!onSendLater) return;
    if (!goesIn && given.length > 0) {
      onToast(whyNotIn(workspace));
      return;
    }
    setLeaving(true);
    try {
      const left = await onSendLater(
        currentValue.trim(),
        attachments.map((a) => a.attachment),
        running ? 'answer' : 'agents',
        given.map(({ file }) => file)
      );
      if (!left) return;
      if (running) setSteerText('');
      dropFiles(attachments, given);
    } finally {
      setLeaving(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // This Enter picks a word, for example in Japanese or with an accent. Safari only tells by 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const canSendLater =
    onSendLater &&
    Boolean(currentValue.trim()) &&
    !readOnly &&
    !sending &&
    (running ? !pausedOnError : agentsAtLimit.length > 0);

  const modePill = (
    <button
      type="button"
      className="mode-pill-btn"
      onClick={onOpenModeSheet}
      aria-haspopup="dialog"
      aria-label={hasWorkflow ? 'Mode: Workflow' : `Mode: ${pillLabel}, Quality: ${quality}`}
    >
      <span className={hasOwnName ? 'mode-pill-label team-name' : 'mode-pill-label'}>{pillLabel}</span>
      {quality === 'deep' && !hasWorkflow && <span className="role-pill">Deep</span>}
      <span aria-hidden="true">▾</span>
    </button>
  );

  const isBringing = (sending || leaving) && given.some(({ file }) => file instanceof File);
  const addLabel = goesIn ? 'Add files for the workspace' : 'Add a picture, PDF or text file';
  const idlePlaceholder = sending
    ? 'Sending your message…'
    : readOnly
      ? 'You are offline. Write now, send later.'
      : question || askPlaceholder(intent, selectedAgents);

  return (
    <div
      className="field-group"
      data-unsent={
        Object.values(unsent).some(
          (u) => u.attachments.length + u.pdfs.length + u.given.length > 0 || u.steerText.trim()
        )
          ? ''
          : undefined
      }
    >
      {attachments.length + pdfs.length + given.length > 0 && (
        <div
          className={`composer-attachments${attachments.length + given.length > 2 ? ' many' : ''}${given.length > MANY_GIVEN ? ' scrolls' : ''}`}
        >
          {attachments.map((att) => (
            <div key={att.id} className="attachment-chip">
              {att.previewUrl ? (
                <img
                  src={att.previewUrl}
                  alt={att.attachment.filename}
                  className="attachment-thumb"
                />
              ) : (
                <span className="attachment-thumb attachment-file-icon">
                  <FileIcon />
                </span>
              )}
              <span className="attachment-name" dir="auto">{att.attachment.filename}</span>
              <button
                type="button"
                className="icon-btn attachment-remove-btn"
                aria-label={`Remove ${att.attachment.filename}`}
                onClick={() =>
                  change(place, (before) => ({
                    attachments: before.attachments.filter((a) => a.id !== att.id),
                  }))
                }
              >
                <CloseIcon size={14} />
              </button>
            </div>
          ))}
          {pdfs.map((pdf) => (
            <PdfCard
              key={pdf.id}
              pdf={pdf}
              lookers={whoCanLook(selectedAgents, providers)}
              roomForPictures={Math.max(0, MAX_PICTURES - pictureCount)}
              onUnlock={(password) => pendingPdfs.unlock(pdf.id, password)}
              onDraw={(count) => pendingPdfs.draw(pdf, count)}
              onRemove={() => pendingPdfs.remove(pdf.id)}
            />
          ))}
          {given.map((one) => (
            <div key={one.id} className="attachment-chip">
              <span className="attachment-thumb attachment-file-icon">
                <FileIcon />
              </span>
              <span className="attachment-text">
                <span className="attachment-name" dir="auto">{one.file.name}</span>
                <span className="attachment-size">{formatSize(bytesOf(one.file))}</span>
              </span>
              <button
                type="button"
                className="icon-btn attachment-remove-btn"
                aria-label={`Remove ${one.file.name}`}
                disabled={sending}
                onClick={() => {
                  change(place, (before) => ({ given: before.given.filter(({ id }) => id !== one.id) }));
                  onTakeBack?.(one.file);
                }}
              >
                <CloseIcon size={14} />
              </button>
            </div>
          ))}
          {attachments.map(
            (att) =>
              att.note && (
                <div key={`note-${att.id}`} className="attachment-warning" role="status">
                  {att.note}
                </div>
              )
          )}
          {(running || picturesNote) && (
            <div className="attachment-warning" role="status">
              {running ? 'Pictures and files go with your next message, not with a note.' : picturesNote}
            </div>
          )}
          {!running && !goesIn && given.length > 0 && (
            <div className="attachment-warning" role="status">
              {whyNotIn(workspace)}
            </div>
          )}
          {longFiles && (
            <div className="attachment-warning" role="status">
              That is a lot of text. The agents will only get the beginning and the end of long
              files.
            </div>
          )}
        </div>
      )}

      {!running && noneReady && (
        <div className="attachment-warning composer-provider-warning" role="status">
          <WithCode text={sayNobodyReady(providers)} />
          {nobodySetUp && (
            <>
              <CommandLine command="npm run doctor" />
              <CommandLine command={AIS_COMMAND} />
            </>
          )}
          <ProviderReconnect providers={providers} onReconnect={onReconnectProvider} />
        </div>
      )}

      {canSendLater && (
        <div className="send-later">
          <button
            type="button"
            className="btn-secondary"
            disabled={leaving || pdfs.length > 0}
            onClick={() => void handleSendLater()}
          >
            <ClockIcon />
            {running
              ? 'Send when this answer is done'
              : `Send when ${describeReturn(agentsAtLimit, providers)}`}
          </button>
          {running && modePill}
        </div>
      )}

      <div className="composer-box">
        {(note || isBringing) && (
          <p className="before-sending" role="status">
            {isBringing ? 'Bringing your files to your Mac…' : note}
          </p>
        )}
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
            {!running && modePill}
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
                  aria-label={addLabel}
                  title={addLabel}
                  disabled={goesIn ? given.length >= MAX_GIVEN : pictureCount >= MAX_PICTURES && fileCount >= MAX_TEXT_FILES}
                >
                  <PaperclipIcon />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={goesIn || workspace === 'loading' ? undefined : `image/*,application/pdf,.pdf,text/*,application/json,${TEXT_FILE_ACCEPT}`}
                  multiple
                  className="hidden-file-input"
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? [], withPlainName);
                    e.target.value = '';
                    void addFiles(files);
                  }}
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
