import { useEffect, useRef, useState, type RefObject } from 'react';
import { findTerms, type SearchAnswer, type SearchConversation, type SearchHit } from '../../shared/search.js';
import { api } from '../lib/api.js';
import { describeWriter, formatWhen } from '../lib/find.js';
import { CloseIcon, SearchIcon } from './Icons.js';

/** Long enough not to ask for every letter, short enough not to feel like waiting. */
const TYPING_PAUSE_MS = 220;

interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** What has been found, for the way there with the Enter key. */
  resultsRef: RefObject<HTMLElement | null>;
}

export function SearchField({ value, onChange, resultsRef }: SearchFieldProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <div className="search-field">
      <SearchIcon className="search-field-icon" />
      <input
        ref={inputRef}
        type="search"
        className="field-input"
        aria-label="Search your conversations"
        placeholder="Search"
        value={value}
        maxLength={200}
        enterKeyHint="search"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange('');
          }
          // On a phone this also closes the keyboard, which covers half of what was found.
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            const first = resultsRef.current?.querySelector<HTMLElement>('button');
            if (first) first.focus();
            else e.currentTarget.blur();
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="icon-btn"
          aria-label="Clear the search"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
        >
          <CloseIcon size={16} />
        </button>
      )}
    </div>
  );
}

interface SearchState {
  answer: SearchAnswer | null;
  problem: string | null;
  searching: boolean;
}

/** What was found stays while the next answer is on its way, so that the list does not flicker. */
function useSearch(query: string, attempt: number): SearchState {
  const [state, setState] = useState<SearchState>({ answer: null, problem: null, searching: true });
  useEffect(() => {
    let wanted = true;
    setState((prev) => ({ ...prev, searching: true }));
    const timer = window.setTimeout(() => {
      api.search(query).then(
        (answer) => wanted && setState({ answer, problem: null, searching: false }),
        (err: unknown) =>
          wanted &&
          setState({
            answer: null,
            problem: err instanceof Error ? err.message : 'That did not work.',
            searching: false,
          }),
      );
    }, TYPING_PAUSE_MS);
    return () => {
      wanted = false;
      window.clearTimeout(timer);
    };
  }, [query, attempt]);
  return state;
}

function describeResult({ terms, conversations, more }: SearchAnswer): string {
  if (terms.length === 0) return 'Type a little more.';
  if (conversations.length === 0) return 'Nothing found';
  if (more) return `The best ${conversations.length} conversations`;
  return conversations.length === 1 ? '1 conversation' : `${conversations.length} conversations`;
}

interface SearchResultsProps {
  query: string;
  resultsRef: RefObject<HTMLDivElement | null>;
  /** Deleted here, although the Mac may still have it for a moment. */
  isDeleted: (threadId: string) => boolean;
  /** `hit` is the message to show, or null for the conversation as a whole. */
  onOpen: (threadId: string, hit: SearchHit | null, terms: string[]) => void;
}

export function SearchResults({ query, resultsRef, isDeleted, onOpen }: SearchResultsProps) {
  const [attempt, setAttempt] = useState(0);
  const { answer: latest, problem, searching } = useSearch(query, attempt);
  const answer = latest && {
    ...latest,
    conversations: latest.conversations.filter((c) => !isDeleted(c.threadId)),
  };

  return (
    <div className="drawer-list" ref={resultsRef} aria-busy={searching}>
      <p className="search-status" role="status">
        {problem ?? (answer ? describeResult(answer) : 'Searching…')}
      </p>
      {problem && (
        <button type="button" className="btn-secondary" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      )}
      {answer && answer.terms.length > 1 && answer.conversations.length === 0 && (
        <p className="search-hint">All the words have to be in one conversation. Try fewer.</p>
      )}
      {answer?.conversations.map((conversation) => (
        <FoundConversation
          key={conversation.threadId}
          conversation={conversation}
          terms={answer.terms}
          query={query}
          onOpen={onOpen}
        />
      ))}
      {answer?.more && (
        <p className="search-hint">There are more. Another word helps to find the right one.</p>
      )}
    </div>
  );
}

interface FoundConversationProps extends Pick<SearchResultsProps, 'query' | 'onOpen'> {
  conversation: SearchConversation;
  terms: string[];
}

function FoundConversation({ conversation, terms, query, onOpen }: FoundConversationProps) {
  const [all, setAll] = useState<SearchConversation | null>(null);
  const [problem, setProblem] = useState(false);
  useEffect(() => setAll(null), [conversation]);

  const { threadId, title, archived, updatedAt } = conversation;
  const { hits, moreHits } = all ?? conversation;
  const showAll = () => {
    setProblem(false);
    api.search(query, threadId).then(
      (answer) => setAll(answer.conversations[0] ?? null),
      () => setProblem(true),
    );
  };

  return (
    <section className="found-item" aria-label={title || 'Untitled conversation'}>
      <button type="button" className="found-title" onClick={() => onOpen(threadId, null, terms)}>
        <span className="thread-item-title">
          <Marked text={title || 'Untitled conversation'} terms={terms} />
        </span>
        {(archived || hits.length === 0) && (
          <span className="found-when">{archived ? 'Archived' : formatWhen(updatedAt)}</span>
        )}
      </button>
      {hits.map((hit) => (
        <button
          key={hit.messageId}
          type="button"
          className="found-hit"
          onClick={() => onOpen(threadId, hit, terms)}
        >
          <span className="found-who">
            <span>{describeWriter(hit)}</span>
            <span className="found-when">{formatWhen(hit.createdAt)}</span>
          </span>
          <span className="found-excerpt">
            <Marked text={hit.excerpt} terms={terms} />
          </span>
        </button>
      ))}
      {moreHits > 0 &&
        (all ? (
          <p className="search-hint">and {moreHits} more</p>
        ) : (
          <button type="button" className="btn-ghost found-more" onClick={showAll}>
            {problem ? 'That did not work. Try again' : `Show ${moreHits} more`}
          </button>
        ))}
    </section>
  );
}

function Marked({ text, terms }: { text: string; terms: string[] }) {
  let at = 0;
  const parts = findTerms(text, terms).map(([start, end]) => {
    const before = text.slice(at, start);
    at = end;
    return (
      <span key={start}>
        {before}
        <mark>{text.slice(start, end)}</mark>
      </span>
    );
  });
  return (
    <>
      {parts}
      {text.slice(at)}
    </>
  );
}
