import { html } from 'hono/html';
import { LIBRARY_LIMITS, type LibraryEntry, type LibraryItem } from '../../shared/library.js';
import { diffLines, hasHidden, splitLines } from '../changes/lines.js';
import type { Found, FoundWhat } from './found-here.js';
import { chevron, type Html, type Sheet } from './mac-page-frame.js';
import { act, back, field, inText, noteBox, type Note, type Typed } from './mac-page-views.js';
import { size, wholeText, type Parcel, type ParcelList, type ParcelText } from './parcel.js';

/* Skills, roles and plugins that somebody else wrote. */

const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
export const placeOf = (link: string): string => inText(link.replace(/^https?:\/\/(?:www\.)?/, '').replace('/tree/', ', '));
const kindOf = ({ kind }: Pick<LibraryItem, 'kind'>): string => (kind === 'role' ? 'Role' : 'Skill');

// --- The start of it ---

export function skillsSheet(base: string, entries: readonly LibraryEntry[], typed: Typed, note: Note | null): Sheet {
  return {
    title: 'Skills and plugins',
    body: html`${back(base)}
<div class="head"><h1>Skills and plugins</h1><p>A skill is a text that tells your agents how to do something. A plugin holds skills, roles and services in one. Here you take over what somebody else made for Claude, ChatGPT, Cursor or Grok.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/skills">
  ${field({ name: 'from', label: 'A link or a folder', value: typed.from, required: true, placeholder: 'https://github.com/example/skills', hint: 'You read all of it before anything is taken over. Nothing in it is started.' })}
  <div class="btns"><button class="btn main">Look at it</button></div>
</form>
${entries.length === 0 ? '' : html`<section class="part"><h2>Taken over</h2><ul class="cards">${entries.map((entry) => takenCard(base, entry))}</ul></section>`}`,
  };
}

const takenCard = (base: string, { item, source }: LibraryEntry): Html => html`<li class="card"><div><h3>${item.title} <span class="tag">${kindOf(item)}</span></h3>
<p class="quiet">From ${placeOf(source!.link)}${source!.commit ? `, version ${source!.commit.slice(0, 7)}` : ''}</p></div>
<div class="btns">${act(`${base}/skills`, 'Look for a newer one', '', { from: source!.link })}<a class="btn danger-ink" href="${base}/skills/remove/${item.kind}/${encodeURIComponent(item.id)}" aria-label="Remove ${item.title}">Remove</a></div></li>`;

export function dropSheet(base: string, { item }: LibraryEntry): Sheet {
  return {
    title: `Remove ${item.title}?`,
    body: html`${back(base, '/skills', 'Skills and plugins')}
<div class="head"><h1>Remove “${item.title}”?</h1><p>It goes out of your library. Conversations in which it is chosen now keep it.</p></div>
<div class="btns">${act(`${base}/skills/remove/${item.kind}/${encodeURIComponent(item.id)}`, 'Remove', 'danger')}<a class="btn" href="${base}/skills">Cancel</a></div>`,
  };
}

// --- A list to pick from ---

/** So many can be looked through without searching. */
const FEW = 15;

export function pickSheet(base: string, id: string, { name, link, entries }: ParcelList, search: string, note: Note | null): Sheet {
  const wanted = search.trim().toLowerCase();
  const found = entries.map((entry, at) => ({ ...entry, at })).filter((entry) => !wanted || `${entry.name} ${entry.about}`.toLowerCase().includes(wanted));
  return {
    title: name,
    body: html`${back(base, '/skills', 'Skills and plugins')}
<div class="head"><h1>${name}</h1><p>From ${placeOf(link)}. Choose what you want to look at.</p></div>
${noteBox(note)}
${entries.length <= FEW ? '' : html`<form class="form" method="get" action="${base}/skills/pick/${id}">${field({ name: 'find', label: `Search in ${entries.length}`, value: search })}<div class="btns"><button class="btn">Search</button></div></form>`}
${found.length === 0 ? html`<p class="note">Nothing here is called that.</p>` : html`<form method="post" action="${base}/skills/pick/${id}"><ul class="rows">${found.map(({ name: title, about, source, why, at }) =>
      source
        ? html`<li><button class="row" name="at" value="${at}"><span class="text"><span class="name">${title}</span><span class="about short">${inText(about)}</span></span><span class="go">${chevron()}</span></button></li>`
        : html`<li><div class="row"><span class="text"><span class="name">${title}</span><span class="about">Not possible: ${why}</span></span></div></li>`)}</ul></form>`}`,
  };
}

// --- One parcel ---

export interface LookFacts {
  id: string;
  parcel: Parcel;
  /** What the library has from the same place, by the id in the parcel. */
  before: ReadonlyMap<string, LibraryEntry>;
  /** Names that something else in the library has. */
  taken: ReadonlyMap<string, string>;
  isConnected(what: FoundWhat): boolean;
  typed: Typed;
  note: Note | null;
}

export function lookSheet(base: string, facts: LookFacts): Sheet {
  const { id, parcel, before, note } = facts;
  const { name, about, source, skills, roles, connections, neverRun, leftOut } = parcel;
  const parts = [...skills, ...roles];
  const fresh = parts.filter((one) => !one.isPartial && !isSame(one, before.get(one.item.id)));
  const isNothing = parts.length + connections.length === 0;
  const what = skills.length > 0 || roles.length === 0 ? 'A skill tells your agents how to work.' : 'A role tells an agent who it is.';
  return {
    title: name,
    body: html`${back(base, '/skills', 'Skills and plugins')}
<div class="head"><h1>${name}</h1>${about ? html`<p>${inText(about)}</p>` : ''}</div>
${noteBox(note)}
${isNothing ? html`<p class="note">There is nothing in it that AI-Collab can use.</p>` : html`<p class="note look"><strong>Read this first.</strong> ${parts.length > 0 ? what : 'A service can read what your agents send it.'} This one comes from ${placeOf(source.link)}${source.at ? `, as of ${day(source.at)}` : ''}, not from us.</p>`}
${parts.length === 0 ? '' : html`<form method="post" action="${base}/skills/look/${id}"><section class="part"><h2>Texts for your agents</h2><ul class="cards">${parts.map((one) => partCard(base, one, facts, parts.length === 1))}</ul>
${fresh.length === 0 ? '' : html`<div class="stick btns wide"><button class="btn main">${fresh.length === 1 && parts.length === 1 ? 'Put it into the library' : 'Take what is ticked'}</button><a class="btn" href="${base}/skills">Cancel</a></div>`}</section></form>`}
${connections.length === 0 ? '' : html`<section class="part"><h2>Services and programs</h2><p class="quiet">They are connected one by one. You see their tools before an agent may use them.</p><ul class="rows">${connections.map((one, at) => connectionRow(base, id, one, at, facts))}</ul></section>`}
${neverRun.length + leftOut.length === 0 ? '' : html`<section class="part"><h2>Left out</h2>${neverRun.length > 0 ? html`<p class="quiet">${neverRun.join(', ')}. AI-Collab never runs these.</p>` : ''}
${leftOut.length > 0 ? html`<ul class="quiet">${leftOut.map((one) => html`<li>${one.what}: ${one.why}</li>`)}</ul>` : ''}</section>`}`,
  };
}

/** Whether the library has exactly this already. The name can be the owner's own. */
export const isSame = ({ item }: ParcelText, entry: LibraryEntry | undefined): boolean => entry !== undefined && wholeText(entry.item) === wholeText(item);

function partCard(base: string, one: ParcelText, { before, taken, typed }: LookFacts, isOnly: boolean): Html {
  const { item, leftOut, doubt, isPartial, link } = one;
  const { id, title, description, text, files = [] } = item;
  const entry = before.get(id);
  const whole = wholeText(item);
  const same = isSame(one, entry);
  const isTicked = typed[`take.${id}`] === 'yes';
  const head = html`<strong>${inText(title)}</strong> <span class="tag">${kindOf(item)}</span> ${entry && !same ? html`<span class="tag new">Changed</span>` : ''}<br><span class="quiet short">${inText(description)}</span>`;
  const canTake = !same && !isPartial;
  return html`<li class="card">
${canTake && !isOnly ? html`<label class="tick"><input type="checkbox" name="take.${id}" value="yes" ${isTicked ? 'checked' : ''}><span>${head}</span></label>` : html`<div>${head}</div>`}
${canTake && isOnly ? html`<input type="hidden" name="take.${id}" value="yes">` : ''}
${same ? html`<p class="state good">Already in your library. Nothing has changed.</p>` : ''}
${hasHidden(whole) ? html`<p class="note look">There are signs in it that nobody can see. They stand as [U+…] in the text below.</p>` : ''}
${doubt ? html`<p class="note look">“${title}” may not work here: ${doubt}.</p>` : ''}
${leftOut.length > 0 ? html`<p class="small">Left out: ${leftOut.join(', ')}.</p>` : ''}
${isPartial ? html`<p class="quiet">There was too much to read at once. Look at this one alone, and nothing is missing.</p><div class="btns"><button class="btn" name="alone" value="${link}">Look at it alone</button></div>` : ''}
${taken.has(id) ? field({ name: `name.${id}`, label: 'Its name in your library', value: typed[`name.${id}`] ?? taken.get(id), hint: `You have “${title}” already, so this one needs another name. ${LIBRARY_LIMITS.title} characters are possible.` }) : ''}
${entry && !same ? html`<div><p class="small">What is different from the one in your library. If you changed that one yourself, your changes are replaced.</p>${changesBetween(wholeText(entry.item), whole)}</div>` : ''}
<details ${isOnly && !same && !entry ? 'open' : ''}><summary>${entry && !same ? 'The whole new text' : 'Read it'}, ${size(whole)}</summary>
${description ? html`<h3 class="small">What it says about itself</h3><div class="words">${inText(description)}</div>` : ''}
<h3 class="small">What your agents read</h3><div class="words">${inText(text)}</div>
${files.map((file) => html`<h3 class="small">${inText(file.path)}</h3><div class="words">${inText(file.text)}</div>`)}</details></li>`;
}

/** Lines of the text around a change. */
const AROUND = 2;

function changesBetween(before: string, now: string): Html {
  const [old, next] = [splitLines(before), splitLines(now)];
  const lines = (some: string[]): string => inText(some.join('').replace(/^\n+|\n+$/g, ''));
  return html`${diffLines(old, next).map(({ aStart, aEnd, bStart, bEnd }) => {
    const [above, gone, fresh, below] = [old.slice(Math.max(0, aStart - AROUND), aStart), old.slice(aStart, aEnd), next.slice(bStart, bEnd), old.slice(aEnd, aEnd + AROUND)];
    return html`<div class="words">${lines(above)}${gone.length > 0 ? html`<del><span class="unseen">Taken away: </span>${lines(gone)}</del>` : ''}${fresh.length > 0 ? html`<ins><span class="unseen">New: </span>${lines(fresh)}</ins>` : ''}${lines(below)}</div>`;
  })}`;
}

function connectionRow(base: string, id: string, { name, what }: Found, at: number, { isConnected }: LookFacts): Html {
  const about = what.kind === 'web' ? new URL(what.url).host : what.kind === 'program' ? `A program on this Mac: ${what.package}` : what.why;
  return html`<li><div class="row"><span class="text"><span class="name">${name} ${isConnected(what) ? html`<span class="tag">Connected</span>` : ''}</span><span class="about">${about}</span></span>
${act(`${base}/skills/look/${id}/connect`, what.kind === 'web' ? 'Connect' : 'Look at it', '', { at: String(at) })}</div></li>`;
}
