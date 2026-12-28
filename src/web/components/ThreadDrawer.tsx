import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ProfileRecord,
  ProviderHealth,
  ThreadSummary,
} from '../../shared/types.js';
import {
  AGENT_META,
  formatRelativeTime,
  getProviderChipBadge,
  isRunActive,
  joinNames,
  listAvailableAgents,
} from '../lib/format.js';
import { TabStrip } from './Choices.js';
import { findOpener } from '../lib/hooks.js';
import {
  CloseIcon,
  EditIcon,
  PinIcon,
  PlusIcon,
  TrashIcon,
} from './Icons.js';

const A2HS_DISMISSED_KEY = 'ai_collab_a2hs_dismissed';

function isIosNonStandalone(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return isIos && !standalone;
}

interface ThreadDrawerProps {
  open: boolean;
  threads: ThreadSummary[];
  activeThreadId: string | null;
  /** Without the Mac: the conversations that are saved on this device. */
  saved: ReadonlySet<string> | null;
  profiles: ProfileRecord[];
  providers: ProviderHealth[];
  onClose: () => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (profileId: string | null) => void;
  onPinThread: (thread: ThreadSummary) => void;
  onRenameThread: (threadId: string, title: string) => void;
  onDeleteThread: (thread: ThreadSummary) => void;
  onOpenProfiles: () => void;
}

export function ThreadDrawer({
  open,
  threads,
  activeThreadId,
  saved,
  profiles,
  providers,
  onClose,
  onSelectThread,
  onCreateThread,
  onPinThread,
  onRenameThread,
  onDeleteThread,
  onOpenProfiles,
}: ThreadDrawerProps) {
  const [filter, setFilter] = useState<'all' | 'active'>('all');
  const [newThreadProfileId, setNewThreadProfileId] = useState<string>('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [a2hsDismissed, setA2hsDismissed] = useState(() => {
    try {
      return localStorage.getItem(A2HS_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });

  // Over the conversation the list behaves like a sheet: it takes the focus and gives it back.
  const drawerRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const drawer = drawerRef.current;
    const opener = findOpener();
    closeButtonRef.current?.focus();
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) onClose();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('keydown', closeOnEscape);
      const now = document.activeElement;
      const movedOn = now && now !== document.body && !drawer?.contains(now);
      if (!movedOn && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open, onClose]);

  const projectProfiles = useMemo(
    () => profiles.filter((p) => p.kind === 'project'),
    [profiles]
  );

  // The open conversation is on screen, so nothing in it is new.
  const unread = (t: ThreadSummary) => t.unreadCount > 0 && t.id !== activeThreadId;
  const attention = threads.filter(
    (t) => unread(t) || isRunActive(t.activeRunStatus) || t.hasPendingDecision
  );
  const visibleThreads = (filter === 'active' ? attention : threads).slice().sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  const healthByProvider = useMemo(() => {
    const map = new Map(providers.map((p) => [p.provider, p]));
    return map;
  }, [providers]);

  const agents = listAvailableAgents(providers);
  const showA2hs = isIosNonStandalone() && !a2hsDismissed;

  const commitRename = (threadId: string) => {
    const next = editingTitle.trim();
    setEditingId(null);
    if (next) {
      onRenameThread(threadId, next);
    }
  };

  return (
    <>
      <div
        className={open ? 'drawer-backdrop open' : 'drawer-backdrop'}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        ref={drawerRef}
        className={open ? 'thread-drawer open' : 'thread-drawer'}
        aria-label="Conversations"
        onBlur={(e) => {
          const next = e.relatedTarget;
          if (open && next && !e.currentTarget.contains(next)) onClose();
        }}
      >
        <div className="drawer-header">
          <div className="brand-lockup">
            <img
              src="/icons/icon.svg"
              alt=""
              className="brand-logo"
              width={28}
              height={28}
            />
            <span>AI-Collab</span>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-btn mobile-only"
            onClick={onClose}
            aria-label="Close conversations"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="drawer-controls">
          <div className="drawer-new-row">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                onCreateThread(newThreadProfileId || null);
                onClose();
              }}
            >
              <PlusIcon />
              New conversation
            </button>
          </div>

          {projectProfiles.length > 0 && (
            <select
              aria-label="Background notes for the new conversation"
              className="profile-select-inline"
              value={newThreadProfileId}
              onChange={(e) => setNewThreadProfileId(e.target.value)}
            >
              <option value="">No background notes</option>
              {projectProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  Notes: {p.name}
                </option>
              ))}
            </select>
          )}

          <TabStrip
            label="Which conversations to show"
            tabs={[
              { value: 'all', label: `All (${threads.length})` },
              {
                value: 'active',
                label: `Active or new${attention.length > 0 ? ` (${attention.length})` : ''}`,
              },
            ]}
            value={filter}
            onChange={setFilter}
          />
        </div>

        <div className="drawer-list" role="list">
          {visibleThreads.length === 0 ? (
            <div className="settings-card">
              <div className="option-card-title">
                {filter === 'active' ? 'All caught up' : 'No conversations yet'}
              </div>
              <div className="option-card-desc">
                {filter === 'active'
                  ? 'Nothing is new, running or waiting for you.'
                  : `Start one to ask ${joinNames(
                      agents.map((id) => AGENT_META[id].name),
                      'or'
                    )}.`}
              </div>
              {threads.length === 0 && (
                <div className="readiness-strip">
                  {agents.map((id) => {
                    const badge = getProviderChipBadge(healthByProvider.get(id));
                    return (
                      <span key={id} className="readiness-pill">
                        <span className={`chip-status-dot ${badge.statusClass}`} />
                        <span>{AGENT_META[id].name}</span>
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            visibleThreads.map((thread) => {
              const isSelected = thread.id === activeThreadId;
              const isEditing = editingId === thread.id;
              const onlyOnMac = saved !== null && !isSelected && !saved.has(thread.id);
              return (
                <div
                  key={thread.id}
                  role="listitem"
                  className={`thread-item${isSelected ? ' active' : ''}${onlyOnMac ? ' only-on-mac' : ''}`}
                >
                  <div className="thread-item-top">
                    {isEditing ? (
                      <form
                        className="drawer-new-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          commitRename(thread.id);
                        }}
                      >
                        <input
                          type="text"
                          className="field-input"
                          value={editingTitle}
                          onChange={(e) => setEditingTitle(e.target.value)}
                          onBlur={() => commitRename(thread.id)}
                          onKeyDown={(e) => {
                            if (e.key !== 'Escape') return;
                            e.stopPropagation();
                            setEditingId(null);
                          }}
                          autoFocus
                          maxLength={120}
                          aria-label="Rename conversation"
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        className="thread-item-title-btn"
                        onClick={() => {
                          onSelectThread(thread.id);
                          onClose();
                        }}
                      >
                        {unread(thread) && (
                          <span className="unread-dot" role="img" aria-label="New" />
                        )}
                        <span className="thread-item-title">
                          {thread.title || 'Untitled conversation'}
                        </span>
                      </button>
                    )}
                  </div>

                  <div className="thread-item-meta">
                    <span>{formatRelativeTime(thread.updatedAt)}</span>
                    {onlyOnMac && <span>Only on your Mac</span>}
                    {thread.activeRunStatus === 'waiting_steer' ? (
                      <span className="status-chip decision">Check the plan</span>
                    ) : (
                      isRunActive(thread.activeRunStatus) &&
                      thread.activeRunStatus !== 'paused_on_error' && (
                        <span className="status-chip running">
                          {thread.activeRunStatus === 'queued' ? 'Waiting' : 'Running'}
                        </span>
                      )
                    )}
                    {thread.hasPendingDecision && (
                      <span className="status-chip decision">Your decision</span>
                    )}
                    {thread.activeRunStatus === 'paused_on_error' && (
                      <span className="status-chip paused">Paused</span>
                    )}
                    {unread(thread) && <span>New</span>}
                    {!isEditing && (
                      <div className="thread-item-actions">
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => onPinThread(thread)}
                          aria-label={thread.pinned ? 'Unpin conversation' : 'Pin conversation'}
                          title={thread.pinned ? 'Unpin' : 'Pin'}
                        >
                          <PinIcon filled={thread.pinned} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => {
                            setEditingId(thread.id);
                            setEditingTitle(thread.title);
                          }}
                          aria-label="Rename conversation"
                          title="Rename"
                        >
                          <EditIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => onDeleteThread(thread)}
                          aria-label="Delete conversation"
                          title="Delete"
                        >
                          <TrashIcon />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="drawer-footer">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              onOpenProfiles();
              onClose();
            }}
          >
            About you and your projects
          </button>

          {showA2hs && (
            <div className="ios-a2hs-tip">
              <div className="ios-a2hs-tip-head">
                <span>Put it on your Home Screen</span>
                <button
                  type="button"
                  className="card-action-btn"
                  onClick={() => {
                    setA2hsDismissed(true);
                    try {
                      localStorage.setItem(A2HS_DISMISSED_KEY, '1');
                    } catch {
                      // Ignore
                    }
                  }}
                >
                  Dismiss
                </button>
              </div>
              <span>
                Tap Safari&apos;s Share button, then <strong>Add to Home Screen</strong>. It opens
                like an app and can send you notifications.
              </span>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
