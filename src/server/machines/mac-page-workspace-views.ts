import { html } from 'hono/html';
import { deletedToo, isClosedOff, MACHINE_LIMITS, MACHINE_SIZES, wallMarks as marksOf, whyClosed, type MachineSize, type WallCheck } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import { agentName, formatMoment, nameAgents } from '../../shared/wording.js';
import { agentMark, markOf, type Html, type Mark, type Sheet } from '../connections/mac-page-frame.js';
import { act, back, linkRow, noteBox, notRunning, select, type AppNow, type Note } from '../connections/mac-page-views.js';
import type { MakingStep, OwnMachine } from './by-owner.js';

/* What the page on the Mac shows about workspaces. Every link and form begins with `base`, the random part of the address. */

const GB = 1024 ** 3;
const ALL_GB = MACHINE_LIMITS.allBytes / GB;
export const inGb = (bytes: number): string => (bytes < 0.05 * GB ? 'less than 0.1 GB' : `${(bytes / GB).toFixed(1).replace('.0', '')} GB`);
const DAYS = 6 * 24 * 60 * 60_000;
/** Something that has been. After a week the name of a day says nothing any more. */
export const whenWords = (at: number, now = Date.now()): string =>
  (now - at < DAYS ? formatMoment(at, now) : new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }));
const gbOfMemory = ({ memoryMb }: Pick<MachineSize, 'memoryMb'>): string => `${Math.round((memoryMb / 1024) * 10) / 10} GB`;
export const sizeWords = (size: MachineSize): string => `Up to ${size.diskGb} GB of disk each, and ${gbOfMemory(size)} of memory while one works`;

const backToStart = (base: string): Html => back(base, '/workspaces', 'Workspaces');
const value = (what: string, words: Html | string): Html => html`<div><dt>${what}</dt><dd>${words}</dd></div>`;
const checkAgain = (base: string, kind = ''): Html => act(`${base}/workspaces/look`, 'Check again', kind);
const more = (base: string): Html => html`<section class="part"><h2>More</h2><ul class="rows">
  ${linkRow(`${base}/`, 'Connections', 'Services that your agents may use, such as Notion or Linear.')}
  ${linkRow(`${base}/ais`, 'Other AIs', 'Ollama, LM Studio, DeepSeek, Qwen and others can answer too.')}</ul></section>
<div class="btns">${act(`${base}/close`, 'Close this page', 'ghost')}<span class="small">It also closes by itself after 30 minutes without use.</span></div>`;

const ABOUT = 'They can install, run and save anything there, without asking you.';

const whatToKnow = (): Html => html`<details><summary>What to know</summary><ul>
<li>They have the internet there, so what you give them can also leave from there.</li>
<li>On the internet they use your home’s address. What they do there looks like you.</li>
<li>The program that makes the computers is young. Closed off does not mean that nothing can go wrong.</li>
<li>You can delete them any time, with everything in them.</li></ul></details>`;

// --- Before anything is set up ---

export interface StartFacts {
  /** Who could use one now. */
  able: readonly ProviderId[];
  /** What to do about those whose program is too old. */
  update: string | null;
  /** Why it is not possible on this Mac, and whether that can change. */
  missing: { words: string; canChange: boolean } | null;
  size: MachineSize;
  loadsBytes: number;
  isElsewhere: boolean;
  /** What was loaded once and is not used, in bytes. */
  leftover: number | null;
  note: Note | null;
}

export function startWorkspacesSheet(base: string, { able, update, missing, size, loadsBytes, isElsewhere, leftover, note }: StartFacts): Sheet {
  const isPossible = !missing && able.length > 0;
  return {
    title: 'Workspaces',
    body: html`<div class="head"><h1>A computer of their own for your AIs</h1><p>It is inside this Mac and closed off from it. ${ABOUT}</p></div>
${noteBox(note)}
${isElsewhere ? html`<p class="note look">Workspaces were set up before, but not on this Mac or not in this folder. Make them again here.</p>` : ''}
<div class="card"><h2>On this Mac</h2>
${missing ? html`<p><span class="state look">${missing.canChange ? 'Not possible now' : 'Not possible'}</span></p><p>${missing.words}</p>` : html`<p><span class="state good">${isPossible ? 'Ready' : 'This Mac can do it'}</span></p>
<dl class="values">
  ${value('Loads once', `About ${Math.ceil(loadsBytes / 1e7) * 10} MB. Unpacked it takes 1.3 GB.`)}
  ${value('Space', `Each conversation that uses one gets its own, with up to ${size.diskGb} GB. All of them together take at most ${ALL_GB} GB.`)}
  ${value('Memory', `${gbOfMemory(size)}, only while one works. One works at a time.`)}
  ${value('Money', 'It costs nothing.')}</dl>`}</div>
${missing || able.length > 0 ? '' : html`<p class="note look">${update ?? 'None of the AIs that can use one is set up on this Mac yet. The README shows how, in step 1.'}</p>`}
${isPossible ? html`<div class="btns wide">${act(`${base}/workspaces/make`, `Make it for ${nameAgents(able)}`, 'main', Object.fromEntries(able.map((id) => [`agent.${id}`, 'yes'])))}
  <a class="btn" href="${base}/workspaces/choose">Choose who, and how big</a></div>${update ? html`<p class="small">${update}</p>` : ''}`
    : missing?.canChange === false ? '' : html`<div class="btns wide">${checkAgain(base, 'main')}</div>`}
${isPossible ? whatToKnow() : ''}
${leftover !== null ? html`<div class="card"><p>Something from before is still here, and nothing uses it. It takes ${inGb(leftover)}.</p><div class="btns"><a class="btn danger-ink" href="${base}/workspaces/delete">Delete it</a></div></div>` : ''}
${more(base)}`,
  };
}

// --- Who, and how big ---

export interface AiRow {
  id: ProviderId;
  isTicked: boolean;
  /** What stands in the way now. */
  problem?: string;
}

const aiTicks = (rows: readonly AiRow[], isTitle = false): Html => html`<fieldset class="part"><legend ${isTitle ? 'class=unseen' : ''}>Who may use one</legend>
${rows.map(({ id, isTicked, problem }) => html`<label class="tick box"><input type="checkbox" name="agent.${id}" value="yes" ${isTicked ? 'checked' : ''} ${problem && !isTicked ? 'disabled' : ''}>${agentMark(id)}
  <span>${agentName(id)}${problem ? html`<br><span class="small">${problem}</span>` : ''}</span></label>`)}</fieldset>`;

/** What can be chosen for one workspace. Never more than half of the memory of this Mac, except what stands there already. */
export function sizesFor(now: MachineSize, macMemoryMb: number): { disk: number[]; memory: number[] } {
  const { least, most } = MACHINE_SIZES.memoryMb;
  const all = [least, 3_072, 4_096, most].filter((mb) => mb === least || mb <= macMemoryMb / 2);
  const inOrder = (values: number[]): number[] => [...new Set(values)].sort((a, b) => a - b);
  return { disk: inOrder([MACHINE_SIZES.diskGb.least, 10, MACHINE_SIZES.diskGb.most, now.diskGb]), memory: inOrder([...all, now.memoryMb]) };
}

const sizeFields = (now: MachineSize, macMemoryMb: number): Html => {
  const { disk, memory } = sizesFor(now, macMemoryMb);
  return html`${select('disk', 'Space for each', disk.map((gb) => ({ value: String(gb), words: `Up to ${gb} GB` })), String(now.diskGb), {
    hint: `It takes only what is written in it. All of them together take at most ${ALL_GB} GB.`,
  })}
${select('memory', 'Memory while one works', memory.map((mb) => ({ value: String(mb), words: gbOfMemory({ memoryMb: mb }) })), String(now.memoryMb), {
    hint: 'More helps with large programs. This Mac has less for itself meanwhile.',
  })}`;
};

export interface ChooseFacts {
  rows: readonly AiRow[];
  size: MachineSize;
  macMemoryMb: number;
  note: Note | null;
}

export const chooseWhoSheet = (base: string, { rows, size, macMemoryMb, note }: ChooseFacts): Sheet => ({
  title: 'Who may use one?',
  body: html`${backToStart(base)}
<div class="head"><h1>Who may use one, and how big is it?</h1><p>You can change both later.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/workspaces/make"><input type="hidden" name="chosen" value="yes">
${aiTicks(rows)}
${sizeFields(size, macMemoryMb)}
<div class="btns wide"><button class="btn main">Make it</button></div></form>
${whatToKnow()}`,
});

/** `basedOn`: who could use them when this was shown. */
export const whoSheet = (base: string, { rows, basedOn, note }: { rows: readonly AiRow[]; basedOn: string; note: Note | null }): Sheet => ({
  title: 'Who may use one?',
  body: html`${backToStart(base)}
<div class="head"><h1>Who may use a workspace?</h1><p>It is off in every conversation until you switch it on there. All who may use it share the one of that conversation.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/workspaces/who"><input type="hidden" name="basedOn" value="${basedOn}">
${aiTicks(rows, true)}
<div class="btns"><button class="btn main">Save</button><a class="btn ghost" href="${base}/workspaces">Cancel</a></div></form>`,
});

export const sizeSheet = (base: string, { size, macMemoryMb, note }: Omit<ChooseFacts, 'rows'>): Sheet => ({
  title: 'How big?',
  body: html`${backToStart(base)}
<div class="head"><h1>How big may each be?</h1><p>This counts for new ones. One that is there keeps its size until you press “Start fresh” in the app.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/workspaces/size">${sizeFields(size, macMemoryMb)}
<div class="btns"><button class="btn main">Save</button><a class="btn ghost" href="${base}/workspaces">Cancel</a></div></form>`,
});

// --- While something is under way ---

const MAKING: { at: MakingStep['at']; now: string; done: string }[] = [
  { at: 'program', now: 'Getting the program that runs it', done: 'Got the program that runs it' },
  { at: 'linux', now: 'Getting Linux for it', done: 'Got Linux for it' },
  { at: 'start', now: 'Starting it for the first time', done: 'It has started' },
  { at: 'wall', now: 'Checking that it is closed off', done: 'It is closed off' },
];
const inMb = (bytes: number): number => Math.round(bytes / 1e6);

/** What is told while it lasts. The page has no script, so it is loaded again every two seconds. */
export interface Live {
  title: string;
  hint: string;
  /** Only while workspaces are being made. */
  step?: MakingStep;
  /** Missing: it cannot be stopped. */
  stop?: string;
}

function steps(step: MakingStep): Html {
  const reached = MAKING.findIndex(({ at }) => at === step.at);
  const bytes = 'bytes' in step && step.bytes ? `, ${inMb(step.bytes.done)} of ${inMb(step.bytes.all)} MB` : '';
  return html`<ol class="marks card">${MAKING.map(({ now, done }, i) => {
    if (i < reached) return html`<li class="good"><span class="mark">${markOf('good')}</span><span>${done}</span></li>`;
    if (i > reached) return html`<li class="next"><span class="mark"></span><span>${now}</span></li>`;
    return html`<li aria-current="step"><span class="mark"><span class="turning little" aria-hidden="true"></span></span><strong role="status">${now}${bytes}</strong></li>`;
  })}</ol>`;
}

export const liveSheet = (base: string, jobId: string, { title, hint, step, stop }: Live): Sheet => ({
  title,
  again: { seconds: 2 },
  body: html`<div class="head">${step ? '' : html`<div class="turning" aria-hidden="true"></div>`}<h1>${title}…</h1><p ${step ? '' : 'role=status'}>${hint}</p></div>
${step ? steps(step) : ''}
${stop === undefined ? '' : html`<div class="btns">${act(`${base}/workspaces/wait/${jobId}/stop`, 'Stop')}<span class="small">${stop}</span></div>`}`,
});

// --- Whether it is closed off ---

export type SecondLock = 'on' | 'missing' | 'not_here';

export function wallMarks(wall: WallCheck, secondLock?: SecondLock): Html {
  const isClosed = isClosedOff(wall);
  const row = (mark: Mark, words: string): Html => html`<li class="${mark}"><span class="mark">${markOf(mark)}</span>${mark === 'bad' ? html`<strong>${words}</strong>` : html`<span>${words}</span>`}</li>`;
  return html`<ul class="marks card">${marksOf(wall).map(({ mark, words }) => row(mark, words))}${isClosed ? row('good', 'Nothing of yours is in it') : ''}
${secondLock === 'on' ? row('good', 'A second lock is around it') : secondLock === 'missing' ? row('none', 'There is no second lock around it: macOS did not let it start in there') : ''}</ul>`;
}

const NO_PROOF = 'This shows that these ways are closed now. It is no proof that there is no other.';
const stateOfWall = (wall: WallCheck | null): string => whyClosed(wall, { mac: 'this Mac', allow: '' }) ?? 'Closed off';

export interface WallFacts {
  wall: WallCheck | null;
  secondLock?: SecondLock;
  canGoOn: boolean;
  note: Note | null;
}

export function wallSheet(base: string, { wall, secondLock, canGoOn, note }: WallFacts): Sheet {
  const isClosed = isClosedOff(wall);
  const hasYes = wall?.lines.some(({ sign, found }) => found === 'open' && sign !== undefined && wall.yesTo?.includes(sign));
  return {
    title: isClosed ? 'Closed off' : 'It stays closed',
    body: html`${backToStart(base)}
<div class="head"><h1>${isClosed ? 'Workspaces are closed off' : 'Workspaces stay closed'}</h1>
<p>${isClosed ? `Tried ${whenWords(wall!.at)}, from inside a new one that was deleted again.` : `${stateOfWall(wall)} Nothing was given to an AI.`}</p></div>
${noteBox(note)}
${wall?.checkedFor ? wallMarks(wall, secondLock) : ''}
${canGoOn ? html`<p class="quiet">If you know this and want it, you can go on anyway. That counts for ${wall!.lines.some(({ to, found }) => to === 'vpn' && found === 'open') ? 'this VPN' : 'this router'}, and not for another one.</p>` : ''}
<div class="btns wide">${act(`${base}/workspaces/check`, 'Check again', isClosed ? '' : 'main')}
${canGoOn ? act(`${base}/workspaces/wall/yes`, 'Go on anyway') : ''}
${hasYes ? act(`${base}/workspaces/wall/no`, 'Do not go on with it any more') : ''}
${isClosed ? '' : html`<a class="btn danger-ink" href="${base}/workspaces/delete">Delete it</a>`}</div>
${isClosed ? html`<p class="small">${NO_PROOF}</p>` : ''}`,
  };
}

export interface ReadyFacts {
  agents: readonly ProviderId[];
  wall: WallCheck;
  secondLock?: SecondLock;
  app: AppNow;
}

export const readySheet = (base: string, { agents, wall, secondLock, app }: ReadyFacts): Sheet => ({
  title: 'Your workspaces are ready',
  body: html`<div class="head"><h1>Your workspaces are ready</h1><p>${nameAgents(agents)} may use one now. Each conversation gets its own with the first question that uses it.</p></div>
${wallMarks(wall, secondLock)}
<p class="small">${NO_PROOF}</p>
<div class="card"><h2>How to use one</h2><p>In the app, tap <strong>Chat only</strong> in the message box and switch on <strong>Workspace</strong>.</p>${notRunning(app)}</div>
<div class="btns wide"><a class="btn main" href="${base}/workspaces">Done</a></div>`,
});

// --- What is set up ---

export type Stand = 'on' | 'off' | 'closed' | 'load' | 'old_app' | 'not_possible';
const STANDS: Record<Stand, { words: string; tone: 'good' | 'look' | 'bad' | '' }> = {
  on: { words: 'Switched on', tone: 'good' },
  off: { words: 'Switched off', tone: '' },
  closed: { words: 'Stays closed', tone: 'look' },
  load: { words: 'Needs its program again', tone: 'look' },
  old_app: { words: 'Needs a newer AI-Collab', tone: 'bad' },
  not_possible: { words: 'Not possible now', tone: 'look' },
};

export interface MachineRow {
  id: string;
  title: string;
  bytes: number;
  usedAt: number;
  isOn: boolean | null;
  offersDelete: boolean;
}
export interface WorkspacesFacts {
  stand: Stand;
  isOn: boolean;
  missing: string | null;
  agents: readonly ProviderId[];
  update: string | null;
  size: MachineSize;
  wall: WallCheck | null;
  machines: readonly MachineRow[];
  /** Of everything in the folder, with Linux and the program. */
  bytes: number;
  note: Note | null;
}

/** A hole was found in the program that this version of the app loads. */
export const OLD_APP = 'The program that runs workspaces may not be used any more. A newer one comes with the newest AI-Collab. In its folder in the Terminal, type “git pull” and then “npm run deploy:mac”. Then open this page again.';

const nameOf = (title: string): string => title.trim() || 'A conversation without a name';

export function workspacesSheet(base: string, { stand, isOn, missing, agents, update, size, wall, machines, bytes, note }: WorkspacesFacts): Sheet {
  const at = `${base}/workspaces`;
  const { words, tone } = STANDS[stand];
  const helps: Record<Stand, Html | string> = {
    on: '',
    off: html`<p>No AI can use one. What is in them stays.</p><div class="btns">${act(`${at}/on`, 'Switch on', 'main')}</div>`,
    closed: html`<p>${stateOfWall(wall)}</p><div class="btns">${act(`${at}/check`, 'Check again', 'main')}<a class="btn" href="${at}/wall">Look at it</a></div>`,
    load: html`<p>The program that runs them is missing, or this version of AI-Collab wants a newer one. Your workspaces stay as they are.</p><div class="btns">${act(`${at}/update`, 'Get it', 'main')}</div>`,
    old_app: html`<p>${OLD_APP}</p>`,
    not_possible: html`<p>${missing}</p><div class="btns">${checkAgain(base, 'main')}</div>`,
  };
  const row = ({ id, title, bytes: takes, usedAt, isOn: isAwake, offersDelete }: MachineRow): Html =>
    linkRow(`${at}/w/${id}`, nameOf(title), html`${isAwake ? html`<span class="state good">Switched on now</span><br>` : ''}${inGb(takes)} · last used ${whenWords(usedAt)}${offersDelete ? '. You have not needed it for a month, so perhaps you can delete it' : ''}`);
  return {
    title: 'Workspaces',
    body: html`<div class="head"><h1>Workspaces</h1><p>A computer of their own for your AIs, inside this Mac and closed off from it. ${ABOUT}</p></div>
${noteBox(note)}
<div class="card"><p><span class="state ${tone}">${words}</span></p>${helps[stand]}</div>
<ul class="rows">
  ${linkRow(`${at}/who`, 'Who may use one', html`${agents.length > 0 ? nameAgents(agents) : 'Nobody'}${update ? html`<br>${update}` : ''}`)}
  ${linkRow(`${at}/size`, 'How big', sizeWords(size))}
  ${linkRow(`${at}/wall`, 'Closed off', wall && isClosedOff(wall) ? `Yes. Tried ${whenWords(wall.at)}` : stand === 'closed' ? 'What was tried' : stateOfWall(wall))}</ul>
<section class="part"><h2>In your conversations</h2>
${machines.length > 0 ? html`<ul class="rows">${machines.map(row)}</ul>` : html`<p class="quiet">No conversation has one yet. It gets its own with the first question that uses it.</p>`}
<p class="small">All of it takes ${inGb(bytes)} on this Mac, with Linux and the program. Deleting files in one does not give your Mac the space back. Deleting the workspace does.</p></section>
<div class="btns wide">${isOn ? act(`${at}/off`, 'Switch all off') : ''}<a class="btn danger-ink" href="${at}/delete">Delete everything</a></div>
${stand === 'on' || stand === 'closed' ? html`<details><summary>A workspace does not start</summary><div class="part"><p class="quiet">This loads what is missing and tries it again. Your workspaces stay as they are.</p><div class="btns">${act(`${at}/update`, 'Prepare it again')}</div></div></details>` : ''}
${more(base)}`,
  };
}

// --- One of them, and the end of all ---

/** What of the owner lies in a workspace and goes with it. */
type Along = Pick<OwnMachine, 'project' | 'hasMoments'>;
const alsoGoes = (all: readonly Along[]): string => deletedToo({ projects: all.flatMap(({ project }) => project ?? []), hasMoments: all.some(({ hasMoments }) => hasMoments) });
const withSpace = (words: string): string => (words ? `${words} ` : '');

export interface MachineFacts extends MachineRow, Along {
  /** The conversation has it switched on. */
  isUsedThere: boolean;
}

export function machineSheet(base: string, { id, title, bytes, usedAt, isOn, isUsedThere, ...along }: MachineFacts, note: Note | null): Sheet {
  const at = `${base}/workspaces/w/${id}`;
  return {
    title: nameOf(title),
    body: html`${backToStart(base)}
<div class="head"><h1>${nameOf(title)}</h1><p>The workspace of this conversation.</p></div>
${noteBox(note)}
<dl class="values card">${value('Now', isOn ? 'Switched on' : isUsedThere ? 'Asleep. The next question there wakes it.' : 'Switched off')}
${value('Takes', inGb(bytes))}${value('Last used', whenWords(usedAt))}</dl>
${isOn || isUsedThere ? html`<div class="btns">${act(`${at}/off`, 'Switch it off')}</div>` : ''}
<div class="card"><h2>Delete it?</h2><p>Everything in it goes. ${withSpace(alsoGoes([along]))}What was said in the conversation stays, and so do the files that were made for you there. This cannot be undone.</p>
<div class="btns">${act(`${at}/delete`, 'Delete it', 'danger')}</div></div>`,
  };
}

/** `machines`: null when nothing is set up, and something from before is still there. */
export function deleteAllSheet(base: string, { machines, bytes, isShared }: { machines: readonly Along[] | null; bytes: number; isShared: boolean }): Sheet {
  const count = machines && machines.length;
  const all = count === null ? 'What is still here from before goes, with every workspace in it.' : count === 0 ? 'No conversation has a workspace yet.' : `${count === 1 ? 'The workspace of one conversation goes' : `The workspaces of ${count} conversations go`}, with everything in ${count === 1 ? 'it' : 'them'}.`;
  return {
    title: 'Delete everything?',
    body: html`${backToStart(base)}
<div class="head"><h1>Delete everything?</h1><p>${all} ${withSpace(alsoGoes(machines ?? []))}${isShared
    ? 'The program and Linux stay, because another AI-Collab on this Mac uses them.'
    : `The program and Linux go too. Together that is ${inGb(bytes)}.`}</p>
<p>What was said in your conversations stays, and so do the files that were made for you there. This cannot be undone.</p></div>
<div class="btns wide">${act(`${base}/workspaces/delete`, 'Delete everything', 'danger')}<a class="btn" href="${base}/workspaces">Keep it</a></div>`,
  };
}

export const madeUpSheet = (base: string): Sheet => ({
  title: 'Workspaces',
  body: html`${back(base)}<div class="head"><h1>Here workspaces are only made up</h1><p>The setting AI_COLLAB_PRETEND_WORKSPACES is on, so there is nothing to set up.</p></div>`,
});
