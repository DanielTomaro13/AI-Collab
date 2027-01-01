import { useCallback, useEffect, useRef, useState } from 'react';
import type { MachinesOverview } from '../../../shared/machines.js';
import { formatMoment } from '../../../shared/wording.js';
import { ApiClientError } from '../../lib/api.js';
import { machinesApi, type InWorkspace } from '../../lib/api-machines.js';
import { fileNameOf, formatSize, isOn, plainLine, plainOutput } from '../../lib/machines.js';
import { saveFromAddress } from '../../lib/save-file.js';
import { whatHappened, type Act } from '../../lib/use-workspaces.js';
import { ChevronIcon, FileIcon, FolderIcon, SaveIcon } from '../Icons.js';
import { useAct } from './use-act.js';

interface WorkspaceFilesProps {
  id: string;
  /** Below the folder of the workspace. Empty: that folder. */
  path: string;
  overview: MachinesOverview | null;
  online: boolean;
  act: Act;
  onOpenFiles: (path: string) => void;
  onToast: (message: string) => void;
}

type Seen = { kind: 'asleep' } | { kind: 'failed'; words: string } | { kind: 'other'; words: string } | InWorkspace;

/** What the two folders are for that are always there. */
const FOLDERS: Partial<Record<string, string>> = { 'from-you': 'What you sent', results: 'What is made for you' };

/** A folder of a workspace, or one text in it. It can only be looked at while the workspace is awake. */
export function WorkspaceFiles({ id, path, overview, online, act, onOpenFiles, onToast }: WorkspaceFilesProps) {
  const [seen, setSeen] = useState<Seen | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const { busy, run } = useAct(act, onToast);
  const newest = useRef(0);
  /** The page that is on screen. Null: only why it cannot be seen. */
  const readPage = useRef<string | null>(null);
  const page = `${id} ${path}`;
  const wasOnline = useRef(online);

  const look = useCallback(async (from = 0) => {
    const asked = (newest.current += 1);
    setIsLoading(true);
    const next = await machinesApi.look(id, path, from).catch((err: unknown): Seen => {
      if (err instanceof ApiClientError && err.problem === 'machine_asleep') return { kind: 'asleep' };
      // It answered, and this is a file that is no text.
      if (err instanceof ApiClientError && err.status === 400) return { kind: 'other', words: 'This file is not text.' };
      return { kind: 'failed', words: whatHappened(err) };
    });
    if (newest.current !== asked) return;
    setIsLoading(false);
    readPage.current = next.kind === 'asleep' || next.kind === 'failed' ? null : page;
    setSeen((now) => (from > 0 && now ? joined(now, next) : next));
  }, [id, path, page]);

  const row = overview?.machines.find((one) => one.id === id);
  const state = row?.state === 'waking' ? 'waking' : row && isOn(row.state) ? 'awake' : 'asleep';
  useEffect(() => {
    const isBack = online && !wasOnline.current;
    wasOnline.current = online;
    // Before a question it goes off and on again for a moment. What somebody reads stays there meanwhile.
    if (readPage.current === page && state !== 'asleep' && !isBack) setIsLoading(false);
    else if (online) void look();
    return () => {
      newest.current += 1;
    };
    // Awake again, it is looked at again.
  }, [look, online, page, state]);

  const wake = () => void run('wake', () => machinesApi.wake(id)).then((worked) => (worked ? look() : undefined));

  if (!seen) return <p className="option-card-desc" role="status">{online ? 'Loading…' : 'Needs your Mac.'}</p>;
  if (seen.kind === 'asleep') {
    return (
      <div className="settings-card">
        <div className="settings-row" role="status">
          <span className="row-text">{busy === 'wake' || row?.state === 'waking' ? 'Waking up…' : 'Asleep.'}</span>
          <button type="button" className="btn-primary" disabled={!online || busy !== null || row?.state === 'waking'} onClick={wake}>
            Wake it
          </button>
        </div>
      </div>
    );
  }
  if (seen.kind === 'failed') {
    return (
      <div className="settings-row" role="status">
        <span className="option-card-desc">{seen.words}</span>
        <button type="button" className="pill-btn" onClick={() => void look()}>
          Try again
        </button>
      </div>
    );
  }
  if (seen.kind === 'folder') {
    const entries = seen.entries.toSorted((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder'));
    return (
      <>
        {path && <p className="option-card-desc machine-path">{plainLine(path)}</p>}
        <section className="settings-card" aria-label="Files">
          {entries.length === 0 && <span className="option-card-desc">Nothing in here.</span>}
          <ul className="plain-list ai-rows">
            {entries.map(({ name, kind, bytes, changedAt }) => {
              const isOpened = kind === 'folder' || kind === 'file';
              return (
                <li key={name}>
                  <button type="button" className="ai-row" disabled={!isOpened || !online} onClick={() => onOpenFiles(path ? `${path}/${name}` : name)}>
                    {kind === 'folder' ? <FolderIcon size={20} /> : <FileIcon size={20} />}
                    <span className="ai-row-text">
                      <span className="option-card-title">{plainLine(name)}</span>
                      <span className="option-card-desc">
                        {kind === 'folder'
                          ? ((path === '' && FOLDERS[name]) || 'Folder')
                          : kind === 'file'
                            ? `${formatSize(bytes)} · ${formatMoment(changedAt)}`
                            : 'A link. The app does not follow it.'}
                      </span>
                    </span>
                    {isOpened && <ChevronIcon size={18} className="ai-row-go" />}
                  </button>
                </li>
              );
            })}
          </ul>
          <More next={seen.next} isLoading={isLoading} onMore={look} />
        </section>
      </>
    );
  }
  return (
    <>
      <div className="settings-row">
        <span className="row-text option-card-desc machine-path">{plainLine(path)}</span>
        <button
          type="button"
          className="btn-secondary"
          disabled={!online || busy !== null}
          onClick={() => void saveFromAddress(machinesApi.fileUrl(id, path), fileNameOf(path)).then((words) => words && onToast(words))}
        >
          <SaveIcon size={16} />
          Save
        </button>
      </div>
      {seen.kind === 'other' ? (
        <p className="option-card-desc">{seen.words} Save it to open it in another app.</p>
      ) : (
        <>
          {seen.text === '' ? (
            <p className="option-card-desc">This file is empty.</p>
          ) : (
            <pre className="machine-text machine-file" tabIndex={0}>
              {plainOutput(seen.text)}
            </pre>
          )}
          {seen.isCut && <p className="option-card-desc">Long lines are cut here. The saved file has everything.</p>}
          <More next={seen.next} isLoading={isLoading} onMore={look} />
        </>
      )}
    </>
  );
}

function More({ next, isLoading, onMore }: { next: number | null; isLoading: boolean; onMore: (from: number) => Promise<void> }) {
  if (next === null) return null;
  return (
    <div>
      <button type="button" className="btn-secondary" disabled={isLoading} onClick={() => void onMore(next)}>
        {isLoading ? 'Loading…' : 'Show more'}
      </button>
    </div>
  );
}

/** The next part behind what is there. When it is no part of the same, or did not come, it is shown as it is. */
function joined(now: Seen, next: Seen): Seen {
  if (now.kind === 'folder' && next.kind === 'folder') return { ...next, entries: [...now.entries, ...next.entries] };
  if (now.kind === 'text' && next.kind === 'text') {
    return { ...next, text: now.text + (now.text.endsWith('\n') || now.text === '' ? '' : '\n') + next.text, isCut: now.isCut || next.isCut };
  }
  return next;
}
