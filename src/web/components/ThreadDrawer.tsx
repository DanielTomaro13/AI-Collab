import { useMemo, useState } from 'react';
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

  const projectProfiles = useMemo(
    () => profiles.filter((p) => p.kind === 'project'),
    [profiles]
  );

  const visibleThreads = useMemo(() => {
    const filtered =
      filter === 'active'
        ? threads.filter(
            (t) =>
              t.unreadCount > 0 ||
              isRunActive(t.activeRunStatus) ||
              t.hasPendingDecision ||
              t.activeRunStatus === 'paused_on_error'
          )
        : threads;

    return filtered.slice().sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }, [threads, filter]);

  const activeAttentionCount = useMemo(
    () =>
      threads.filter(
        (t) =>
          t.unreadCount > 0 ||
          isRunActive(t.activeRunStatus) ||
          t.hasPendingDecision ||
          t.activeRunStatus === 'paused_on_error'
      ).length,
    [threads]
  );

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
        className={open ? 'thread-drawer open' : 'thread-drawer'}
        aria-label="Threads"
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
            type="button"
            className="icon-btn mobile-only"
            onClick={onClose}
            aria-label="Close drawer"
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
              New Thread
            </button>
          </div>

          {projectProfiles.length > 0 && (
            <select
              aria-label="Project profile for new thread"
              className="profile-select-inline"
              value={newThreadProfileId}
              onChange={(e) => setNewThreadProfileId(e.target.value)}
            >
              <option value="">No project profile</option>
              {projectProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  Profile: {p.name}
                </option>
              ))}
            </select>
          )}

          <div className="segmented-control" role="tablist" aria-label="Filter threads">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={filter === 'all' ? 'segmented-btn active' : 'segmented-btn'}
              onClick={() => setFilter('all')}
            >
              All ({threads.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'active'}
              className={filter === 'active' ? 'segmented-btn active' : 'segmented-btn'}
              onClick={() => setFilter('active')}
            >
              Active / Unread
              {activeAttentionCount > 0 ? ` (${activeAttentionCount})` : ''}
            </button>
          </div>
        </div>

        <div className="drawer-list" role="list">
          {visibleThreads.length === 0 ? (
            <div className="settings-card">
              <div className="option-card-title">
                {filter === 'active' ? 'All caught up' : 'No threads yet'}
              </div>
              <div className="option-card-desc">
                {filter === 'active'
                  ? 'No unread, running, or pending-decision threads.'
                  : `Start a new thread to ask ${joinNames(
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
                        <span>{AGENT_META[id].shortName}</span>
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
              return (
                <div
                  key={thread.id}
                  role="listitem"
                  className={isSelected ? 'thread-item active' : 'thread-item'}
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
                          autoFocus
                          maxLength={120}
                          aria-label="Rename thread"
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
                        {thread.unreadCount > 0 && (
                          <span className="unread-dot" aria-label="Unread updates" />
                        )}
                        <span className="thread-item-title">
                          {thread.title || 'Untitled Thread'}
                        </span>
                      </button>
                    )}

                    {!isEditing && (
                      <div className="thread-item-actions">
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => onPinThread(thread)}
                          aria-label={thread.pinned ? 'Unpin thread' : 'Pin thread'}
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
                          aria-label="Rename thread"
                          title="Rename"
                        >
                          <EditIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => onDeleteThread(thread)}
                          aria-label="Delete thread"
                          title="Delete"
                        >
                          <TrashIcon />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="thread-item-meta">
                    <span>{formatRelativeTime(thread.updatedAt)}</span>
                    {thread.activeRunStatus === 'waiting_steer' ? (
                      <span className="status-chip decision">Check the plan</span>
                    ) : (
                      isRunActive(thread.activeRunStatus) && (
                        <span className="status-chip running">Running</span>
                      )
                    )}
                    {thread.hasPendingDecision && (
                      <span className="status-chip decision">Needs Decision</span>
                    )}
                    {thread.activeRunStatus === 'paused_on_error' && (
                      <span className="status-chip paused">Paused</span>
                    )}
                    {thread.unreadCount > 0 && <span>{thread.unreadCount} new</span>}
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
            Context Profiles ({profiles.length})
          </button>

          {showA2hs && (
            <div className="ios-a2hs-tip">
              <div className="ios-a2hs-tip-head">
                <span>Install on iPhone</span>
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
                Tap Safari&apos;s Share button, then <strong>Add to Home Screen</strong> for full
                standalone mode &amp; push alerts.
              </span>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
