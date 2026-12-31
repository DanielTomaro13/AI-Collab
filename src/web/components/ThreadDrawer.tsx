import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { SearchHit } from '../../shared/search.js';
import type {
  ProfileRecord,
  ProviderHealth,
  ThreadSummary,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import {
  formatRelativeTime,
  getProviderChipBadge,
  isRunActive,
  joinNames,
  listAvailableAgents,
} from '../lib/format.js';
import { pickerWords } from '../lib/linked.js';
import { MemoryHere } from '../lib/ais-context.js';
import { WaitingCount } from './ais/WaitingCount.js';
import { TabStrip } from './Choices.js';
import { SearchField, SearchResults } from './ConversationSearch.js';
import { useArchivedThreads } from '../lib/archived.js';
import { describeAge } from '../lib/find.js';
import { useHeldOrder } from '../lib/held-order.js';
import { findOpener } from '../lib/hooks.js';
import { LinkedPill } from './LinkedPill.js';
import {
  ArchiveIcon,
  CloseIcon,
  PinIcon,
  PlusIcon,
  TrashIcon,
} from './Icons.js';

const A2HS_DISMISSED_KEY = 'ai_collab_a2hs_dismissed';
/** Drawing every one of some thousand conversations would make the list slow to open. */
const ROWS_AT_ONCE = 80;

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
  /** False while the Mac cannot be reached. It does the searching and keeps what is archived. */
  online: boolean;
  /** Deleted here, although the Mac may still have it for a moment. */
  isDeleted: (threadId: string) => boolean;
  onClose: () => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (profileId: string | null) => void;
  onPinThread: (thread: ThreadSummary) => void;
  onArchiveThread: (thread: ThreadSummary) => void;
  onDeleteThread: (thread: ThreadSummary) => void;
  /** Opens what was found, at the message if there is one. */
  onOpenFound: (threadId: string, hit: SearchHit | null, terms: string[]) => void;
  onOpenAis: () => void;
  /** Absent while there is nothing in the library. */
  onOpenLibrary?: () => void;
}

export function ThreadDrawer({
  open,
  threads,
  activeThreadId,
  saved,
  profiles,
  providers,
  online,
  isDeleted,
  onClose,
  onSelectThread,
  onCreateThread,
  onPinThread,
  onArchiveThread,
  onDeleteThread,
  onOpenFound,
  onOpenAis,
  onOpenLibrary,
}: ThreadDrawerProps) {
  const waiting = useContext(MemoryHere).view.waiting.length;
  const [filter, setFilter] = useState<'all' | 'active' | 'archived'>('all');
  const [query, setQuery] = useState('');
  const searching = online && query.trim() !== '';
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const archived = useArchivedThreads(online && filter === 'archived', threads);
  const [rows, setRows] = useState(ROWS_AT_ONCE);
  useEffect(() => setRows(ROWS_AT_ONCE), [filter]);
  const [newThreadProfileId, setNewThreadProfileId] = useState<string>('');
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

  /** The row the keyboard is at. When it is archived or deleted, the one in its place is next. */
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedRow = useRef<{ row: Element; at: number } | null>(null);
  useEffect(() => {
    const was = focusedRow.current;
    if (!was || was.row.isConnected) return;
    focusedRow.current = null;
    if (document.activeElement !== document.body) return;
    const left = listRef.current?.querySelectorAll<HTMLElement>('.thread-item-title-btn') ?? [];
    (left[was.at] ?? left[left.length - 1])?.focus({ preventScroll: true });
  });

  const projectProfiles = useMemo(
    () => profiles.filter((p) => p.kind === 'project'),
    [profiles]
  );

  // The open conversation is on screen, so nothing in it is new.
  const unread = (t: ThreadSummary) => t.unreadCount > 0 && t.id !== activeThreadId;
  const attention = threads.filter(
    (t) =>
      unread(t) || isRunActive(t.activeRunStatus) || t.hasPendingDecision || t.changedFiles > 0
  );
  const listed =
    filter === 'archived'
      ? ((online && archived.threads) || [])
          .filter((t) => !isDeleted(t.id))
          .map((t) => ({ ...t, pinned: false }))
      : filter === 'active'
        ? attention
        : threads;
  const timeInList = useHeldOrder(open);
  const visibleThreads = listed.slice().sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return timeInList(b) - timeInList(a);
  });
  const ageOf = (t: ThreadSummary) => describeAge({ pinned: t.pinned, updatedAt: timeInList(t) });

  const healthByProvider = useMemo(() => {
    const map = new Map(providers.map((p) => [p.provider, p]));
    return map;
  }, [providers]);

  const agents = listAvailableAgents(providers);
  const showA2hs = isIosNonStandalone() && !a2hsDismissed;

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

        <div className={searching ? 'drawer-controls searching' : 'drawer-controls'}>
          {online ? (
            <SearchField value={query} onChange={setQuery} resultsRef={resultsRef} />
          ) : (
            <p className="search-hint">
              Searching needs your Mac. It works again when your Mac can be reached.
            </p>
          )}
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
            {onOpenLibrary && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  onOpenLibrary();
                  onClose();
                }}
              >
                Library
              </button>
            )}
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
              { value: 'all', label: 'All' },
              {
                value: 'active',
                label: `Active or new${attention.length > 0 ? ` (${attention.length})` : ''}`,
              },
              { value: 'archived', label: 'Archived' },
            ]}
            value={filter}
            onChange={setFilter}
          />
        </div>

        {searching && (
          <SearchResults
            query={query}
            resultsRef={resultsRef}
            isDeleted={isDeleted}
            onOpen={(threadId, hit, terms) => {
              onOpenFound(threadId, hit, terms);
              onClose();
            }}
          />
        )}
        <div
          ref={listRef}
          className="drawer-list"
          role="list"
          hidden={searching}
          onFocus={(e) => {
            // After a tap the focus has to stay out of the list: the list closes when it loses it.
            const row = e.target.matches(':focus-visible') ? e.target.closest('.thread-item') : null;
            const rows = [...e.currentTarget.querySelectorAll('.thread-item')];
            focusedRow.current = row && { row, at: rows.indexOf(row) };
          }}
          onBlur={() => {
            focusedRow.current = null;
          }}
        >
          {visibleThreads.length === 0 && filter === 'archived' ? (
            <p className="search-hint" role="status">
              {!online || archived.failed
                ? 'Archived conversations are kept on your Mac. They show up when your Mac can be reached.'
                : archived.threads
                  ? 'Nothing is archived. What you archive goes out of the list, but the search still finds it.'
                  : 'Loading…'}
            </p>
          ) : visibleThreads.length === 0 ? (
            <div className="settings-card">
              <div className="option-card-title">
                {filter === 'active' ? 'All caught up' : 'No conversations yet'}
              </div>
              <div className="option-card-desc">
                {filter === 'active'
                  ? 'Nothing is new, running or waiting for you.'
                  : agents.length > 0
                    ? `Start one to ask ${joinNames(agents.map(agentName), 'or')}.`
                    : 'Set up an AI first. “Your AIs” below says how.'}
              </div>
              {threads.length === 0 && (
                <div className="readiness-strip">
                  {agents.map((id) => {
                    const badge = getProviderChipBadge(healthByProvider.get(id));
                    const linked = pickerWords(id, providers);
                    if (linked) return <LinkedPill key={id} id={id} line={linked.line} />;
                    return (
                      <span key={id} className="readiness-pill">
                        <span className={`chip-status-dot ${badge.statusClass}`} />
                        <span>{agentName(id)}</span>
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            visibleThreads.slice(0, rows).flatMap((thread, i) => {
              const age = ageOf(thread);
              const isFirst = i === 0 || ageOf(visibleThreads[i - 1]!) !== age;
              const isSelected = thread.id === activeThreadId;
              const onlyOnMac = saved !== null && !isSelected && !saved.has(thread.id);
              const row = (
                <div
                  key={thread.id}
                  role="listitem"
                  className={`thread-item${isSelected ? ' active' : ''}${onlyOnMac ? ' only-on-mac' : ''}`}
                >
                  <div className="thread-item-top">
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
                    {thread.changedFiles > 0 &&
                      (!isRunActive(thread.activeRunStatus) ||
                        thread.activeRunStatus === 'paused_on_error') && (
                        <span className="status-chip decision">Check changes</span>
                      )}
                    {thread.activeRunStatus === 'paused_on_error' && (
                      <span className="status-chip paused">Paused</span>
                    )}
                    {unread(thread) && <span>New</span>}
                    <div className="thread-item-actions">
                      {!thread.archived && (
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => onPinThread(thread)}
                          aria-label={thread.pinned ? 'Unpin conversation' : 'Pin conversation'}
                          title={thread.pinned ? 'Unpin' : 'Pin'}
                        >
                          <PinIcon filled={thread.pinned} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={thread.archived ? 'btn-ghost' : 'icon-btn icon-btn-sm'}
                        onClick={() => onArchiveThread(thread)}
                        aria-label={thread.archived ? 'Bring back conversation' : 'Archive conversation'}
                        title={thread.archived ? 'Bring back' : 'Archive'}
                      >
                        <ArchiveIcon out={thread.archived} />
                        {thread.archived && 'Bring back'}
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
                  </div>
                </div>
              );
              if (!isFirst) return [row];
              const heading = (
                <div key={age} role="listitem">
                  <h3 className="drawer-heading">{age}</h3>
                </div>
              );
              return [heading, row];
            })
          )}
          {visibleThreads.length > rows && (
            <div role="listitem">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setRows((n) => n + ROWS_AT_ONCE)}
              >
                Show older conversations
              </button>
            </div>
          )}
        </div>

        <div className="drawer-footer">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              onOpenAis();
              onClose();
            }}
          >
            Your AIs
            <WaitingCount count={waiting} />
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
