import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { MachineView, ProjectHere, ProjectLook } from '../../../shared/machines.js';
import { machinesApi } from '../../lib/api-machines.js';
import { fileNameOf, plainLine } from '../../lib/machines.js';
import {
  fitsOneLook, sayHeld, sayIgnored, sayMoreFolders, sayMostGone, sayNotTaken, sayPictures, sayTooMany, sayUnseen, sayWhere, sortStaying,
} from '../../lib/projects.js';
import { saveFromAddress } from '../../lib/save-file.js';
import { WorkspaceHere } from '../../lib/use-workspaces.js';
import { Said, WithCode } from '../WithCode.js';

/** So many files that stay there have a line of their own at first. */
const LINES = 5;

/** What a tap led to. `isInUse`: only for a moment. */
interface Told {
  words: string;
  isInUse?: boolean;
  isNothing?: boolean;
}

/**
 * Below the newest answer: what is different in the project of the workspace and does not stand on the card, each with the one
 * thing that helps. Nothing at all where there is no project, and while an answer is written.
 */
export function ProjectFound() {
  const { news, project, access, online, onOpenAis, onToast } = useContext(WorkspaceHere);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Told | null>(null);
  const here = news?.project;
  const look = here?.look;
  const isUsed = news?.machine?.state === 'working' && busy === null;
  useEffect(() => {
    // What was in the way is over by the time that this is on screen again.
    if (isUsed) setSaid((now) => (now?.isInUse ? null : now));
  }, [isUsed]);
  if (!here || !project || here.state !== 'in') return null;
  // Somebody works there now, so all of this may be different in a moment. A look from here counts as work as well.
  if (isUsed) return null;

  const act = (name: string, what: () => Promise<Told | string | null>) => {
    setBusy(name);
    setSaid(null);
    void what().then((told) => {
      setBusy(null);
      if (told) setSaid(typeof told === 'string' ? { words: told } : told);
    });
  };
  const find = async (): Promise<Told | null> => {
    const found = await project.find();
    if ('problem' in found) return { words: found.problem, isInUse: found.isInUse };
    return found.isNew ? null : { words: 'Nothing new to look at.', isNothing: true };
  };
  /** The next look does something else than the one before, so that has to be known first. */
  const changeAndFind = (name: string, body: Parameters<typeof project.change>[0]) =>
    act(name, async () => (await project.change(body)) ?? (await find()));

  const off = !online || busy !== null;
  const held = (look?.held ?? []).map((one) => sayHeld(one, here, access));
  // Whatever was in the way is not any more, so the next look brings it.
  const isUnseen = here.isUnseen || held.includes(null);
  const heldBack = held.filter((one) => one !== null);
  const hasLines =
    isUnseen || heldBack.length > 0 || (look !== undefined && (look.stays.length > 0 || look.moreStay > 0 || look.ignored > 0 || look.notTaken > 0 || look.tooMany !== undefined || look.isMostGone));
  // Somebody else has looked meanwhile, and nothing is left to do here.
  if (!hasLines && (!said || said.isInUse)) return null;
  // Above it stands why nothing came.
  const isSaidAlready = said?.isNothing === true && Boolean(look?.tooMany?.waiting);

  return (
    <section className="project-found" aria-label={`“${here.name}” in the workspace`}>
      {look?.isMostGone && (
        <Line words={sayMostGone(here.name)}>
          <button
            type="button"
            className="pill-btn"
            disabled={off}
            onClick={() => act('again', async () => {
              const problem = await project.change({ putAgain: true });
              if (problem === null) onToast(sayWhere({ ...here, state: 'wanted' }));
              return problem;
            })}
          >
            Put it in again
          </button>
        </Line>
      )}
      {isUnseen && (
        <Line words={sayUnseen(here.name)}>
          <button type="button" className="pill-btn" disabled={off} onClick={() => act('find', find)}>
            {busy === 'find' ? 'Looking for changes…' : 'Look for changes now'}
          </button>
        </Line>
      )}
      {look?.tooMany && (
        <TooMany key={look.tooMany.groups.map(({ folder }) => folder).join('\n')} {...look.tooMany} busy={busy === 'part'} off={off} onChoose={(part) => changeAndFind('part', { part })} />
      )}
      {heldBack.map(({ words, command, isLimit, isSwitch }, i) => (
        <Line key={i} words={<>{words}{command && <> <code>{command}</code></>}</>}>
          {isLimit && (
            <button type="button" className="pill-btn" onClick={onOpenAis}>
              Change this under Your AIs
            </button>
          )}
          {isSwitch && (
            <button type="button" className="pill-btn" disabled={off} onClick={() => changeAndFind('suggest', { suggests: true })}>
              {busy === 'suggest' ? 'Looking for changes…' : 'Switch it on'}
            </button>
          )}
        </Line>
      ))}
      {look && look.notTaken > 0 && (
        <Line words={sayNotTaken(look.notTaken)}>
          <button type="button" className="pill-btn" disabled={off} onClick={() => changeAndFind('show', { again: true })}>
            {busy === 'show' ? 'Looking for changes…' : look.notTaken === 1 ? 'Show it again' : 'Show them again'}
          </button>
        </Line>
      )}
      {look && <Stays here={here} look={look} machine={news.machine} online={online} />}
      {look && look.ignored > 0 && <Line words={sayIgnored(look.ignored)} />}
      <p className="project-said" role="status">
        {!isSaidAlready && said?.words}
      </p>
    </section>
  );
}

function Line({ words, children }: { words: ReactNode; children?: ReactNode }) {
  return (
    <div className="project-line">
      <p>{words}</p>
      {children}
    </div>
  );
}

/** What cannot come back: pictures can be saved, and of everything else the reason is said. */
function Stays({ here, look, machine, online }: { here: ProjectHere; look: ProjectLook; machine: MachineView | null; online: boolean }) {
  const { act, onToast } = useContext(WorkspaceHere);
  const [isOpen, setIsOpen] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const moreRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    // The button that opened the list is gone.
    if (isOpen) moreRef.current?.focus({ preventScroll: true });
  }, [isOpen]);
  const { pictures, others, more } = sortStaying(look);
  if (pictures.length + others.length + more === 0) return null;

  const save = async (path: string): Promise<string | null> => {
    if (!machine) return 'This file is not there any more.';
    if (machine.state !== 'awake' && machine.state !== 'working') {
      const problem = await act(() => machinesApi.wake(machine.id));
      if (problem) return problem;
    }
    return saveFromAddress(machinesApi.fileUrl(machine.id, `${here.inside ?? here.name}/${path}`), fileNameOf(path));
  };
  const rows = [...pictures.map((picture) => ({ picture, words: null })), ...others.map((words) => ({ picture: null, words }))];
  const hidden = rows.length - LINES;
  return (
    <>
      {pictures.length > 0 && <p>{sayPictures(pictures.length)}</p>}
      <ul className="plain-list project-stays">
        {(isOpen ? rows : rows.slice(0, LINES)).map(({ picture, words }, i) => (
          <li key={i} {...(i === LINES ? { ref: moreRef, tabIndex: -1 } : {})} className={picture === null ? undefined : 'project-line'}>
            {picture === null ? (
              <Said words={words} />
            ) : (
              <>
                <p>
                  <Said words={[{ code: plainLine(picture) }]} />
                </p>
                <button
                  type="button"
                  className="pill-btn"
                  aria-label={`Save ${plainLine(picture)}`}
                  disabled={!online || saving !== null}
                  onClick={() => {
                    setSaving(picture);
                    void save(picture).then((problem) => {
                      setSaving(null);
                      if (problem) onToast(problem);
                    });
                  }}
                >
                  {saving === picture ? 'One moment…' : 'Save'}
                </button>
              </>
            )}
          </li>
        ))}
        {more > 0 && (isOpen || hidden <= 0) && <li>and {more.toLocaleString('en-US')} more</li>}
      </ul>
      {!isOpen && hidden > 0 && (
        <div>
          <button type="button" className="pill-btn" onClick={() => setIsOpen(true)}>
            and {(hidden + more).toLocaleString('en-US')} more
          </button>
        </div>
      )}
    </>
  );
}

function TooMany({ files, groups, moreGroups, waiting, busy, off, onChoose }: NonNullable<ProjectLook['tooMany']> & { busy: boolean; off: boolean; onChoose: (part: string[]) => void }) {
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const parts = groups.filter(({ folder }) => chosen.includes(folder));
  return (
    <fieldset className="choice-list">
      <legend>{sayTooMany(files, waiting)}</legend>
      {groups.map(({ folder, files: count }) => (
        <label key={folder} className="choice-row">
          <input
            type="checkbox"
            checked={chosen.includes(folder)}
            disabled={off}
            onChange={(e) => setChosen(e.target.checked ? [...chosen, folder] : chosen.filter((one) => one !== folder))}
          />
          <span className="option-card-title">
            {folder === '' ? (
              'At the top'
            ) : (
              <code>
                <bdi dir="ltr">{plainLine(folder)}</bdi>
              </code>
            )}
            {/* There were so many names that nobody counted those in here. */}
            {count > 0 && ` ${count.toLocaleString('en-US')}`}
          </span>
        </label>
      ))}
      {moreGroups !== undefined && <p className="option-card-desc">{sayMoreFolders(moreGroups)}</p>}
      <div>
        <button type="button" className="btn-secondary" disabled={off || !fitsOneLook(parts)} onClick={() => onChoose(parts.map(({ folder }) => folder))}>
          {busy ? 'Looking for changes…' : 'Look at these'}
        </button>
      </div>
    </fieldset>
  );
}

/** The notes that stay at an answer: what went in for it, and what did not. */
export function ProjectNotes({ notes }: { notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return (
    <div className="project-notes">
      {notes.map((note) => (
        <p key={note} className="option-card-desc">
          <WithCode text={plainLine(note)} />
        </p>
      ))}
    </div>
  );
}
