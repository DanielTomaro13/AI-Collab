import { html } from 'hono/html';
import { joinNames } from '../../shared/wording.js';
import type { FoundApp, FoundWhat } from './found-here.js';
import type { Html, Sheet } from './mac-page-frame.js';
import { act, back, field, noteBox, programLimits, tick, type Note, type Typed } from './mac-page-views.js';
import type { PackageFacts, ProgramTarget } from './program.js';

/* Programs that run on this Mac, and what the owner already uses in other apps. */

const LEAST_KEYS = 2;
export const MOST_KEYS = 12;

/** How many fields for keys the form has: always one that is empty. */
const keyRows = (typed: Typed): number => {
  const filled = Object.keys(typed).filter((name) => /^variable\d+$/.test(name) && typed[name]).length;
  return Math.min(MOST_KEYS, Math.max(LEAST_KEYS, filled + 1));
};

/** `typed` never holds the value of a key, so those are entered again. */
export function programSheet(base: string, typed: Typed, note: Note | null): Sheet {
  const keys = Array.from({ length: keyRows(typed) }, (_, i) => i + 1);
  const hasKeys = keys.some((n) => typed[`variable${n}`]);
  return {
    title: 'A program on this Mac',
    body: html`${back(base, '/new', 'Connect a service')}
<div class="head"><h1>A program on this Mac</h1><p>Some connections are programs that run here. They come from npm, the public place where such programs are kept. AI-Collab locks them in: they see only the one folder that you choose.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/new/program">${typed.plugin ? html`<input type="hidden" name="plugin" value="${typed.plugin}">` : ''}
  ${field({ name: 'package', label: 'Its name', value: typed.package, required: true, placeholder: '@example/files', hint: html`As its help page writes it. You can also paste the whole line that begins with <code>npx</code>.` })}
  ${field({ name: 'folder', label: 'A folder that it may read', value: typed.folder, placeholder: '~/Documents/House', hint: 'Leave it empty when it needs none. To get the path of a folder, select it in the Finder and press Option, Command and C. The program can never change what is in it.' })}
  ${tick('internet', 'It may use the internet', typed.internet === 'yes', 'Then it reaches every address on the web, and also devices in your home network. The app cannot limit where to.')}
  <details ${hasKeys ? 'open' : ''}><summary>It needs a key</summary>
    <p class="small">Its help page names each one, for example <code>EXAMPLE_API_KEY</code>. They stay on this Mac, in a file that only you can read.</p>
    ${keys.map((n) => html`<div class="pair">${field({ name: `variable${n}`, label: `Name ${n}`, value: typed[`variable${n}`] })}${field({ name: `value${n}`, label: `Key ${n}`, type: 'password' })}</div>`)}</details>
  <details ${typed.args || (typed.folder && typed.tellFolder !== 'yes') ? 'open' : ''}><summary>What it is started with</summary>
    <div class="field"><label for="args">One word a line</label><textarea id="args" name="args" rows="3" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="args-hint">${typed.args ?? ''}</textarea>
    <p class="small" id="args-hint">Only when its help page asks for it. No keys here: other programs on this Mac can read these words.</p></div>
    ${tick('tellFolder', 'Tell it the folder at the end', typed.tellFolder !== 'no', 'Most programs that read a folder want this.')}</details>
  ${field({ name: 'name', label: 'What do you want to call it?', value: typed.name, hint: 'You can leave this empty.' })}
  <div class="btns"><button class="btn main">Look at it first</button></div>
</form>`,
  };
}

const inMb = (bytes: number): string => (bytes < 1_000_000 ? 'less than 1 MB' : `${Math.round(bytes / 1_000_000).toLocaleString('en-US')} MB`);
const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

export interface Draft {
  id: string;
  name: string;
  target: ProgramTarget;
  facts: PackageFacts;
}

export function startsProgramSheet(base: string, { id, target, facts }: Draft): Sheet {
  return {
    title: 'This starts a program',
    body: html`${back(base, `/new/program?draft=${id}`, 'A program on this Mac')}
<div class="head"><p class="step">Step 1 of 3</p><h1>This starts a program on your Mac</h1></div>
<div class="card"><p><strong>${facts.name}</strong> ${facts.version}, from npm${facts.bytes === null ? '' : `, ${inMb(facts.bytes)}`}.<br>Published by ${facts.publisher} on ${day(facts.publishedAt)}.</p>
<p>${programLimits(target.folder, target.internet)}</p>
${target.args.length > 0 ? html`<p>It is started with: ${target.args.map((word) => html`<code>${word}</code> `)}</p>` : ''}
${target.variables.length > 0 ? html`<p>It gets: ${target.variables.join(', ')}.</p>` : ''}</div>
${facts.warning ? html`<p class="note look">Its publisher says: “${facts.warning}”</p>` : ''}
${facts.isNewest ? '' : html`<p class="note">There is a newer version than this one.</p>`}
<p class="quiet">AI-Collab has not checked this program. Install it only when you trust who publishes it.</p>
<div class="btns wide">${act(`${base}/new/program/${id}`, 'Install and start', 'main')}<a class="btn" href="${base}/new">Cancel</a></div>`,
  };
}

// --- Found on this Mac ---

function aboutFound(what: FoundWhat): Html {
  if (what.kind === 'web') return html`${new URL(what.url).host}`;
  if (what.kind === 'program') return html`A program: ${what.package}${what.remark ? html`<br>${what.remark}` : ''}`;
  return html`Not possible: ${what.why}`;
}

export function foundSheet(base: string, apps: readonly FoundApp[], names: readonly string[], isConnected: (what: FoundWhat) => boolean, note: Note | null): Sheet {
  return {
    title: 'Found on this Mac',
    body: html`${back(base)}
<div class="head"><h1>Found on this Mac</h1><p>What you already use in ${joinNames([...names])}. Nothing there is changed.</p></div>
${noteBox(note)}
${apps.length === 0 ? html`<p class="note">Nothing was found in these apps.</p>` : html`<p class="note">Sign in once more, so that AI-Collab has its own key. What you signed in to there stays there.</p>`}
${apps.map(({ app, found, problem }) => html`<section class="part"><h2>${app}</h2>${problem ? html`<p class="quiet">${problem}</p>` : ''}
${found.length > 0 ? html`<ul class="rows">${found.map(({ id, name, what }) => html`<li><div class="row"><span class="text"><span class="name">${name} ${isConnected(what) ? html`<span class="tag">Connected</span>` : ''}</span><span class="about">${aboutFound(what)}</span></span>
${what.kind === 'no' ? '' : act(`${base}/found`, 'Bring over', '', { id })}</div></li>`)}</ul>` : ''}</section>`)}`,
  };
}
