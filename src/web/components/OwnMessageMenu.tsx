import { useContext, useMemo, useState } from 'react';
import type { MessageRecord, ProviderHealth, ProviderId, RunRecord } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { otherAgents, type OtherAgents } from '../lib/again.js';
import { MemoryHere } from '../lib/ais-context.js';
import { generateIdempotencyKey } from '../lib/api.js';
import { useSheet } from '../lib/hooks.js';
import { isInWorkspace } from '../lib/machines.js';
import { startFrom } from '../lib/memory.js';
import { AgentMark } from './AgentMark.js';
import { AskingCosts } from './AskingCosts.js';
import { BookmarkIcon, ClockIcon, CloseIcon, CopyIcon, EditIcon, MoreIcon } from './Icons.js';
import { LineEditor } from './memory/LineEditor.js';

interface OwnMessageMenuProps {
  message: MessageRecord;
  run: RunRecord | null;
  answers: MessageRecord[];
  providers: ProviderHealth[];
  /** An answer is being written in this conversation, so nothing else can be asked. */
  busy: boolean;
  onChange: (message: MessageRecord, run: RunRecord | null) => void;
  onAsk: (runId: string, agentId: ProviderId, how: OtherAgents['how']) => void;
  /** Makes a scheduled task of it. */
  onRepeat?: (message: MessageRecord) => void;
  onToast: (msg: string) => void;
}

/** What the owner can do with a message they sent. */
export function OwnMessageMenu({
  message,
  run,
  answers,
  providers,
  busy,
  onChange,
  onAsk,
  onRepeat,
  onToast,
}: OwnMessageMenuProps) {
  const [open, setOpen] = useState(false);
  /** Of the line that is made out of this message, once the owner wants one. */
  const [lineId, setLineId] = useState<string | null>(null);
  const memory = useContext(MemoryHere);
  const dialogRef = useSheet(open);
  const others = run && open ? otherAgents(run, answers, providers) : null;
  const close = () => {
    setOpen(false);
    setLineId(null);
  };
  const choose = (act: () => void) => {
    close();
    act();
  };
  const title = lineId ? 'Remember this' : 'Your message';

  return (
    <>
      <button
        type="button"
        className="icon-btn own-message-btn"
        aria-haspopup="dialog"
        aria-label="More for this message"
        onClick={() => setOpen(true)}
      >
        <MoreIcon />
      </button>
      <dialog
        ref={dialogRef}
        className="sheet-dialog"
        aria-label={title}
        onCancel={(e) => {
          e.preventDefault();
          close();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) close();
        }}
      >
        {open && (
          <>
            <div className="sheet-header">
              <h2 className="sheet-title">{title}</h2>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close"
                onClick={close}
              >
                <CloseIcon />
              </button>
            </div>
            {lineId ? (
              <div className="sheet-body">
                <RememberMessage message={message} providers={providers} lineId={lineId} onDone={close} />
              </div>
            ) : (
              <div className="sheet-body own-message-menu">
                <button
                  type="button"
                  className="own-message-row"
                  onClick={() =>
                    choose(
                      () =>
                        void navigator.clipboard
                          ?.writeText(message.content)
                          .then(() => onToast('Copied')),
                    )
                  }
                >
                  <CopyIcon size={20} />
                  <span className="own-message-row-title">Copy</span>
                </button>
                <button
                  type="button"
                  className="own-message-row"
                  disabled={busy}
                  onClick={() => choose(() => onChange(message, run))}
                >
                  <EditIcon size={20} />
                  <span>
                    <span className="own-message-row-title">Change and ask again</span>
                    <span className="option-card-desc">
                      Puts it back in the message box. This one stays as it is.
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="own-message-row"
                  disabled={!memory.online}
                  onClick={() => setLineId(generateIdempotencyKey())}
                >
                  <BookmarkIcon size={20} />
                  <span>
                    <span className="own-message-row-title">Remember this</span>
                    <span className="option-card-desc">
                      {memory.online ? 'Your AIs then know it in every conversation.' : 'Needs your Mac.'}
                    </span>
                  </span>
                </button>
                {onRepeat && (
                  <button type="button" className="own-message-row" onClick={() => choose(() => onRepeat(message))}>
                    <ClockIcon size={20} />
                    <span>
                      <span className="own-message-row-title">Do this regularly…</span>
                      <span className="option-card-desc">Your Mac asks it again at the times you choose.</span>
                    </span>
                  </button>
                )}
                {run && others && others.agents.length > 0 && (
                  <div className="own-message-agents" role="group" aria-label="Ask another agent">
                    <span className="own-message-row-title">
                      {others.how === 'beside' ? 'Ask another agent' : 'Ask one agent alone'}
                    </span>
                    <span className="option-card-desc">
                      {others.how === 'beside'
                        ? `It answers the same question, next to the others${isInWorkspace(run) ? ' and without the workspace' : ''}.`
                        : 'It answers the same question on its own.'}
                    </span>
                    <div className="own-message-agent-row">
                      {others.agents.map((id) => (
                        <button
                          key={id}
                          type="button"
                          className="btn-secondary"
                          disabled={busy}
                          onClick={() => choose(() => onAsk(run.id, id, others.how))}
                        >
                          <AgentMark agentId={id} size={18} />
                          <bdi>{agentName(id)}</bdi>
                        </button>
                      ))}
                    </div>
                    <AskingCosts agents={others.agents} providers={providers} />
                  </div>
                )}
                {busy && (
                  <p className="option-card-desc" role="status">
                    An answer is being written. You can ask again when it is done.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </dialog>
    </>
  );
}

/** The editor of a line that is taken from a message. */
function RememberMessage({
  message,
  providers,
  lineId,
  onDone,
}: Pick<OwnMessageMenuProps, 'message' | 'providers'> & { lineId: string; onDone: () => void }) {
  const { save } = useContext(MemoryHere);
  const start = useMemo(() => startFrom(message, providers), [message, providers]);
  return (
    <LineEditor
      label="Remember this"
      {...start}
      providers={providers}
      saveWord="Remember"
      onSave={async (line) => {
        const from = { threadId: message.threadId, messageId: message.id };
        const saved = await save(lineId, { ...line, basedOn: null, from });
        if (!saved.ok) return saved.message;
        onDone();
        return null;
      }}
      onCancel={onDone}
    />
  );
}
