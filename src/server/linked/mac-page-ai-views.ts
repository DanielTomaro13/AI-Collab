import { html } from 'hono/html';
import {
  LEAD_CONTEXT,
  LEAST_CONTEXT,
  MAX_LINKED,
  TEAM_CONTEXT,
  costWords,
  isFree,
  whereWords,
  type LinkedView,
} from '../../shared/linked.js';
import { countThings } from '../../shared/memory.js';
import type { QualityTier } from '../../shared/types.js';
import { agentMark, chevron, type Html, type Sheet } from '../connections/mac-page-frame.js';
import { act, back, field, linkRow, noteBox, tick, type Note, type Typed } from '../connections/mac-page-views.js';
import { ADDRESS_BUTTONS, KNOWN_AIS, OTHER_ADDRESS, knownAi, type KnownAi } from './known-ais.js';
import type { FoundHere, ModelList } from './lists.js';
import type { LinkedPrice } from './types.js';

/* What the page on the Mac shows about linked AIs. Every link and form begins with `base`, the random part of the address. */

const newTab = (href: string, words: string): Html => html`<a class="btn" href="${href}" target="_blank" rel="noreferrer noopener">${words}</a>`;
/** A row that does something at once, and leads on from there. */
const pressRow = (action: string, name: string, about: Html | string, fields: Record<string, string>): Html => html`<li><form method="post" action="${action}">
  ${Object.entries(fields).map(([field, value]) => html`<input type="hidden" name="${field}" value="${value}">`)}
  <button class="row"><span class="text"><span class="name">${name}</span><span class="about">${about}</span></span><span class="go">${chevron()}</span></button></form></li>`;
const backToAis = (base: string): Html => back(base, '/ais', 'Other AIs');

/** Where one of them stands, as far as this Mac knows it. */
export type Stand = 'on' | 'off' | 'not_tested' | 'not_here' | 'key' | 'no_credit';
const STANDS: Record<Stand, { words: string; tone: 'good' | 'look' | 'bad' | '' }> = {
  on: { words: 'Switched on', tone: 'good' },
  off: { words: 'Switched off', tone: '' },
  not_tested: { words: 'Not tested yet', tone: 'look' },
  not_here: { words: 'Not linked on this Mac', tone: 'look' },
  key: { words: 'Needs a new key', tone: 'bad' },
  no_credit: { words: 'Has no credit left', tone: 'bad' },
};
const standOf = (stand: Stand): Html => html`<span class="state ${STANDS[stand].tone}">${STANDS[stand].words}</span>`;

export interface Shown {
  view: LinkedView;
  stand: Stand;
}

// --- The start ---

export function aisSheet(base: string, ais: readonly Shown[], note: Note | null): Sheet {
  const isEmpty = ais.length === 0;
  return {
    title: 'Other AIs',
    body: html`
<div class="head"><h1>Other AIs</h1><p>Link an AI that is not Claude, Antigravity, Grok or ChatGPT. It can run on this Mac, on another computer of yours, or at a company.</p></div>
${noteBox(note)}
${isEmpty ? firstTime() : html`<ul class="rows">${ais.map((one) => aiRow(base, one))}</ul>`}
<div class="btns wide">${act(`${base}/ais/look`, 'Look for AIs on this Mac', isEmpty ? 'main' : '')}
  <a class="btn ${isEmpty ? '' : 'main'}" href="${base}/ais/new">Link an AI</a></div>
<section class="part"><h2>More</h2><ul class="rows">${linkRow(`${base}/`, 'Connections', 'Services that your agents may use, such as Notion or Linear.')}</ul></section>
<div class="btns">${act(`${base}/close`, 'Close this page', 'ghost')}<span class="small">It also closes by itself after 30 minutes without use.</span></div>`,
  };
}

const firstTime = (): Html => html`<div class="card"><h2>Do you have Ollama or LM Studio?</h2>
<p>Open it, and then look for it here. Its answers cost nothing, and your questions stay on your computer.</p>
<p class="quiet">If you have neither: Ollama is free. Download it, open it, and come back to this page.</p>
<div class="btns">${newTab('https://ollama.com/download', 'Get Ollama')}</div></div>`;

function aiRow(base: string, { view, stand }: Shown): Html {
  const { id, name } = view;
  return html`<li><a class="row" href="${base}/ais/a/${id}">${agentMark(id)}<span class="text"><span class="name">${name}</span>
  <span class="about">${standOf(stand)}<br>${whereWords(view)}</span></span><span class="go">${chevron()}</span></a></li>`;
}

export function foundSheet(base: string, found: readonly FoundHere[]): Sheet {
  const row = ({ choice, name, address }: FoundHere): Html =>
    pressRow(`${base}/ais/new/c/${choice}`, name, 'It answers on this Mac. Link one of its models.', { name, address });
  return {
    title: 'On this Mac',
    body: html`${backToAis(base)}
${found.length > 0
    ? html`<div class="head"><h1>Found on this Mac</h1><p>Nothing is linked by looking. Choose one to go on.</p></div><ul class="rows">${found.map(row)}</ul>`
    : html`<div class="head"><h1>Nothing was found</h1><p>Open Ollama or LM Studio, then look again.</p></div>
<p class="quiet">LM Studio needs one more step: open “Developer” in it and switch on “Start server”.</p>`}
<div class="btns wide">${act(`${base}/ais/look`, 'Look again', found.length > 0 ? '' : 'main')}<a class="btn" href="${base}/ais/new">Choose from a list</a></div>`,
  };
}

// --- Which one ---

export function chooseAiSheet(base: string, note: Note | null): Sheet {
  const words = ({ about, isTried }: KnownAi): Html => html`${about}${isTried ? '' : html` <span class="small">Not tried yet by us.</span>`}`;
  const [homes, companies] = [KNOWN_AIS.filter((one) => one.isHome), KNOWN_AIS.filter((one) => !one.isHome && one.address)];
  const at = (key: string): string => `${base}/ais/new/c/${key}`;
  return {
    title: 'Link an AI',
    body: html`${backToAis(base)}
<div class="head"><h1>Which one?</h1></div>
${noteBox(note)}
<section class="part"><h2>On your own computers</h2><p class="quiet">It costs nothing.</p>
<ul class="rows">${homes.map((one) => pressRow(at(one.key), one.name, words(one), { address: one.address! }))}</ul></section>
<section class="part"><h2>At a company, with your own key</h2><p class="quiet">Your questions leave this Mac, and each answer can cost money.</p>
<ul class="rows">${companies.map((one) => linkRow(at(one.key), one.name, words(one)))}</ul></section>
<section class="part"><h2>Something else</h2><ul class="rows">
  ${linkRow(at(OTHER_ADDRESS), 'Another address', knownAi(OTHER_ADDRESS).about)}</ul>
<div class="btns">${ADDRESS_BUTTONS.map(({ name }) => html`<a class="btn" href="${at(OTHER_ADDRESS)}?for=${encodeURIComponent(name)}">${name}</a>`)}</div></section>`,
  };
}

// --- Address and key ---

export interface WhereForm {
  known: KnownAi;
  /** Of what is linked: "Ollama", "Mistral" or what the owner calls it. */
  name: string;
  action: string;
  back: Html;
  typed: Typed;
  /** Its address was asked and nobody answered. */
  isAway?: boolean;
  note: Note | null;
}

const KEPT = 'It stays in a file on this Mac that only you can read.';

/** How another computer lets this Mac in. */
const LETS_IN: Record<string, string> = {
  ollama: 'On that computer, open the settings of Ollama and switch on “Expose Ollama to the network”.',
  'lm-studio': 'On that computer, open “Developer” in LM Studio and switch on “Serve on Local Network” in the settings there.',
  'llama-cpp': 'On that computer, start it with --host 0.0.0.0, so that others may reach it.',
};
const OPEN_IT: Record<string, string> = {
  ollama: 'Open Ollama on this Mac, wait a moment, and try again.',
  'lm-studio': 'Open LM Studio on this Mac, open “Developer” in it and switch on “Start server”. Then try again.',
  'llama-cpp': 'Start llama-server in the Terminal, and try again.',
};

const passesOnWords = (name: string): Html => html`<p class="note look">${name} passes your questions on to other companies.</p>`;
const rulesOf = (name: string): Html => html`<p class="quiet">Read ${name}’s own rules before you send anything private.</p>`;

/** For a company that the app knows: only the key is missing. */
export function companySheet({ known, name, action, back: backLink, typed, note }: WhereForm): Sheet {
  const { address = '', keyAt, otherEnding, passesOn } = known;
  return {
    title: `Key for ${name}`,
    body: html`${backLink}
<div class="head"><h1>${name} works with a key</h1><p>Your questions leave this Mac, and each answer can cost money.</p></div>
${noteBox(note)}
${passesOn ? passesOnWords(name) : ''}
${keyAt ? html`<div class="card"><h2>Where you get it</h2><p>${keyAt.help}</p><div class="btns">${newTab(keyAt.link, `Open ${name} in a new tab`)}</div></div>` : ''}
<form class="form" method="post" action="${action}">
  ${field({ name: 'key', label: 'The key', type: 'password', required: true, hint: html`It is sent only to <strong>${new URL(address).hostname}</strong>${otherEnding ? ', or to the address that you enter below' : ''}. ${KEPT}` })}
  ${otherEnding ? html`<details ${typed.address ? 'open' : ''}><summary>${name} gave me another address</summary>
    ${field({ name: 'address', label: 'Its address', value: typed.address, placeholder: 'https://…', hint: `Such as that of a region. It ends with ${otherEnding}/compatible-mode/v1.` })}</details>` : ''}
  ${rulesOf(name)}
  <div class="btns"><button class="btn main">Go on</button></div>
</form>`,
  };
}

/** For a program on an own computer that did not answer where it usually is, or that runs on another one. */
export function homeAddressSheet({ known, name, action, back: backLink, typed, isAway, note }: WhereForm): Sheet {
  return {
    title: `Where is ${name}?`,
    body: html`${backLink}
<div class="head"><h1>${isAway ? `${name} does not answer` : `Where is ${name}?`}</h1></div>
${noteBox(note)}
<div class="card"><h2>On this Mac</h2><p>${OPEN_IT[known.key]}</p>
  ${act(action, isAway ? 'Try again' : 'It is on this Mac', 'main', { address: known.address! })}</div>
<div class="card"><h2>On another computer of yours</h2><p>${LETS_IN[known.key]}</p>
<form class="form" method="post" action="${action}">
  ${field({ name: 'address', label: 'Its address', value: typed.address, required: true, placeholder: `mini.local:${known.ports![0]}`, hint: 'The name of that computer, or its number in Tailscale, and behind it a colon and the number that you see here.' })}
  ${keyIfAny()}
  <div class="btns"><button class="btn">Go on</button></div>
</form></div>`,
  };
}

const keyIfAny = (): Html => html`<details><summary>It wants a key</summary>
  ${field({ name: 'key', label: 'The key', type: 'password', hint: `It is sent only to the address above. ${KEPT}` })}</details>`;

export function otherAddressSheet({ name, action, back: backLink, typed, note }: WhereForm): Sheet {
  return {
    title: name || 'Another address',
    body: html`${backLink}
<div class="head"><h1>${name || 'Another address'}</h1><p>${name ? `Link ${name} with a key that you got there.` : 'A program on a computer of yours, or a company. It has to work like OpenAI: many programs call that “OpenAI compatible”.'}</p></div>
${noteBox(note)}
<form class="form" method="post" action="${action}">
  <input type="hidden" name="name" value="${name}">
  ${field({ name: 'address', label: 'Its address', value: typed.address, required: true, placeholder: 'https://api.example.com/v1', hint: 'The help page of the program or company shows it. Often it ends with /v1.' })}
  ${field({ name: 'key', label: 'The key', type: 'password', required: name !== '', hint: `It is sent only to the address above. ${KEPT}${name ? '' : ' Leave it empty if there is none.'}` })}
  <p class="quiet">At a company, your questions leave this Mac and each answer can cost money. Read its own rules before you send anything private.</p>
  <div class="btns"><button class="btn main">Go on</button></div>
</form>`,
  };
}

/** For a program at home that the app does not know: only the owner can tell where the questions end. */
export function whoAnswersSheet(action: string, backLink: Html, address: string, typed: Typed, note: Note | null): Sheet {
  return {
    title: 'Who answers there?',
    body: html`${backLink}
<div class="head"><h1>Who answers there?</h1><p>AI-Collab does not know the program at <strong>${address}</strong>. Some programs do not answer themselves.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${action}">
  <fieldset class="part"><legend class="unseen">Who answers there?</legend>
  ${radio('answers', 'itself', 'It answers itself', 'The model runs on that computer. Nothing leaves it.', typed.answers)}
  ${radio('answers', 'company', 'It passes questions on to a company', 'Then your questions leave your computers, and an answer can cost money.', typed.answers)}</fieldset>
  ${field({ name: 'company', label: 'If it passes them on: to whom?', value: typed.company, placeholder: 'OpenAI' })}
  <div class="btns"><button class="btn main">Go on</button></div>
</form>`,
  };
}

const radio = (name: string, value: string, words: string, about: Html | string, chosen?: string): Html => html`<label class="tick box">
  <input type="radio" name="${name}" value="${value}" required ${chosen === value ? 'checked' : ''}><span>${words}${about ? html`<br><span class="small">${about}</span>` : ''}</span></label>`;

// --- Models ---

export interface Room {
  tokens: number;
  pages: number;
  /** On a computer of the owner. A company has it anyway. */
  needsMemory: boolean;
}
export interface ModelForm {
  known: KnownAi;
  /** "Ollama", "DeepSeek": who has these models. */
  name: string;
  isCompany: boolean;
  action: string;
  back: Html;
  list: ModelList | null;
  /** What stands in the fields at first. */
  now: { fast?: string; deep?: string; tokens: number; seesPictures: boolean };
  /** The app sets how much it takes in at once, or the owner knows it. Empty: the server says it. */
  rooms: readonly Room[];
  /** The server does not say whether a model sees pictures. */
  asksForPictures: boolean;
  /** Where the owner says that it is on another computer. */
  elsewhere?: string;
  again: string;
  isWithoutProtection: boolean;
  note: Note | null;
}

const PULL = 'ollama pull gemma4:e2b';

function noModelSheet({ known, name, back: backLink, again, list, note }: ModelForm): Sheet {
  const isOllama = known.key === 'ollama';
  return {
    title: `${name} has no model yet`,
    body: html`${backLink}
<div class="head"><h1>${name} has no model yet</h1><p>A model is what answers you. You need one on that computer.</p></div>
${noteBox(note)}
${isOllama
    ? html`<div class="card"><h2>How to get one</h2><ol><li>Open Ollama and choose a model there, for example gemma4.</li><li>Send it any message. Ollama then downloads the model. That can take a while: a small one has about 7 GB.</li><li>Come back to this page and look again.</li></ol>
<details><summary>I would rather use the Terminal</summary><p class="quiet">Copy this line into the Terminal and press Return:</p><pre class="words" tabindex="0">${PULL}</pre></details></div>`
    : html`<p>Open ${name} and download a model there. Then look again.</p>`}
${elsewhereWords(list, name)}
<div class="btns wide">${act(again, 'Look again', 'main')}</div>`,
  };
}

const several = (n: number, one: string, many: string): string => (n === 1 ? `One ${one}` : `${n} ${many}`);
function elsewhereWords(list: ModelList | null, name: string): Html | '' {
  const { elsewhere = 0, odd = 0 } = list ?? {};
  const who = name === 'Ollama' ? 'ollama.com' : 'a company';
  return html`${elsewhere > 0 ? html`<p class="small">${several(elsewhere, 'model is', 'models are')} not shown, because ${who} answers ${elsewhere === 1 ? 'it' : 'them'} and not your computer.</p>` : ''}
${odd > 0 ? html`<p class="small">${several(odd, 'model is', 'models are')} not shown, because of signs in the name that the app cannot use.</p>` : ''}`;
}

const pages = (n: number): string => `about ${n} ${n === 1 ? 'page' : 'pages'}`;
const roomWords = ({ tokens, pages: n, needsMemory }: Room): string =>
  `${pages(n)[0]!.toUpperCase()}${pages(n).slice(1)}${tokens < TEAM_CONTEXT ? ', too little for a team' : needsMemory ? ', needs much memory' : ''}`;

function select(name: string, label: string, options: readonly { value: string; words: string }[], chosen: string | undefined, o: { hint?: Html | string; empty?: string } = {}): Html {
  return html`<div class="field"><label for="${name}">${label}</label>
  <select id="${name}" name="${name}" ${o.hint ? html`aria-describedby="${name}-hint"` : ''} ${o.empty === undefined ? 'required' : ''}>
  ${o.empty !== undefined ? html`<option value="">${o.empty}</option>` : options.some(({ value }) => value === chosen) ? '' : html`<option value="">Choose one</option>`}
  ${options.map(({ value, words }) => html`<option value="${value}" ${value === chosen ? 'selected' : ''}>${words}</option>`)}</select>
  ${o.hint ? html`<p class="small" id="${name}-hint">${o.hint}</p>` : ''}</div>`;
}

export function modelSheet(form: ModelForm): Sheet {
  const { known, name, isCompany, action, back: backLink, list, now, rooms, asksForPictures, elsewhere, isWithoutProtection, note } = form;
  if (list?.models.length === 0) return noModelSheet(form);
  const options = (list?.models ?? []).map((model) => ({ value: model.name, words: model.name }));
  const [fastHint, deepHint] = ['Answers with Fast, which is the usual way.', 'Answers with Deep, for hard questions. The same one is fine.'];
  return {
    title: `A model of ${name}`,
    body: html`${backLink}
<div class="head"><h1>Which model?</h1><p>${name} answers. Choose the model that you want to ask.</p></div>
${noteBox(note)}
${isWithoutProtection ? html`<p class="note look">Your questions travel unprotected through your home network.</p>` : ''}
<form class="form" method="post" action="${action}">
  ${options.length > 0
    ? html`${select('fast', 'Fast', options, now.fast, { hint: fastHint })}${select('deep', 'Deep', options, now.deep === now.fast ? undefined : now.deep, { hint: deepHint, empty: 'The same as for Fast' })}`
    : html`<p class="quiet">${name} does not say which models it has. Its help page shows how they are called.</p>
  ${field({ name: 'fast', label: 'Fast', value: now.fast, required: true, hint: fastHint })}${field({ name: 'deep', label: 'Deep', value: now.deep === now.fast ? '' : now.deep, hint: 'Leave it empty for the same one.' })}`}
  ${rooms.length > 0
    ? select('tokens', 'How much it reads at once', rooms.map((room) => ({ value: String(room.tokens), words: roomWords(room) })), String(now.tokens), {
        hint: known.key === 'ollama'
          ? 'More needs more memory, and it takes longer until an answer begins.'
          : `Do not choose more than ${isCompany ? 'the model can read' : 'you set in that program'}. If you do not know it, leave this as it is.`,
      })
    : ''}
  ${asksForPictures ? tick('pictures', 'It can look at pictures', now.seesPictures, 'If you are not sure, leave this off.') : ''}
  ${elsewhereWords(list, name)}
  <div class="btns"><button class="btn main">Go on</button></div>
</form>
${known.key === 'lm-studio' ? html`<p class="small">LM Studio can pass questions on to another computer of yours. AI-Collab cannot see that.</p>` : ''}
${elsewhere ? html`<p><a href="${elsewhere}">${name} runs on another computer</a></p>` : ''}`,
  };
}

// --- What it costs ---

/** Whether an answer can cost anything, as far as the app knows. */
export const canCost = (view: Pick<LinkedView, 'price'>): boolean => !isFree(view);

/** Never in contradiction to `costWords`, which stand on the same page. */
function spendWords({ price }: Pick<LinkedView, 'price'>, limits: string): string {
  if (!canCost({ price })) return 'Its price is 0, so no spending limit stops it.';
  const isFreeInPart = typeof price === 'object' && price !== null && (price.fast === 0 || price.deep === 0);
  return `${isFreeInPart ? 'Some answers cost' : 'Each answer costs'} money, ${limits}.`;
}

const ZERO_FROM: Partial<Record<LinkedPrice['from'], string>> = {
  list: 'This 0 comes from the service itself',
  owner: 'You entered this 0 for the old address',
};

export interface PriceForm {
  name: string;
  action: string;
  back: Html;
  models: Record<QualityTier, string>;
  typed: Typed;
  /** Who said the 0 that stands in the fields, while nobody confirmed it. */
  zeroFrom?: LinkedPrice['from'];
  note: Note | null;
}

export function priceSheet(o: PriceForm): Sheet {
  const { name, action, back: backLink, models, typed, zeroFrom, note } = o;
  const pair = (quality: QualityTier, model: string): Html => html`<fieldset class="part"><legend>${model}</legend><div class="pair">
  ${field({ name: `${quality}In`, label: 'Input, in dollars', value: typed[`${quality}In`], placeholder: '0.50' })}
  ${field({ name: `${quality}Out`, label: 'Output, in dollars', value: typed[`${quality}Out`], placeholder: '1.50' })}</div></fieldset>`;
  return {
    title: `What ${name} costs`,
    body: html`${backLink}
<div class="head"><h1>What does it cost?</h1><p>With the price the app can show what an answer costs, and stop at your limits in time.</p></div>
${noteBox(note)}
${zeroFrom ? html`<p class="note look">${ZERO_FROM[zeroFrom]}, and no spending limit can stop answers that cost 0.</p>` : ''}
<form class="form" method="post" action="${action}">
  <p class="quiet">The company has a page about prices. It names one for input and one for output, each for a million tokens. Enter 0 if it is free.</p>
  ${pair('fast', models.fast)}${models.deep === models.fast ? '' : pair('deep', models.deep)}
  <div class="btns"><button class="btn main">Save the price</button><button class="btn" name="unknown" value="yes">I do not know it</button></div>
  <p class="small">Without a price the app counts each answer as very expensive, so your limits are reached early.</p>
</form>`,
  };
}

/** Before another model takes the place of the one that answers now. */
export function changeSheet(o: { name: string; action: string; back: Html; models: Record<QualityTier, string>; address: string | null; canCost: boolean }): Sheet {
  const { name, action, back: backLink, models, address } = o;
  return {
    title: `Change ${name}`,
    body: html`${backLink}
<div class="head"><h1>Change ${name}?</h1><p>From now on ${models.fast} answers${models.deep === models.fast ? '' : `, and ${models.deep} with Deep`}${address ? html`, at <strong>${address}</strong>` : ''}. The app first asks one short question to see that it works.${o.canCost ? ' This can cost a few cents at most.' : ''}</p></div>
<div class="btns wide">${act(action, 'Test it and keep it', 'main')}</div>`,
  };
}

// --- Name, and who may choose it ---

export interface NameForm {
  action: string;
  back: Html;
  view: Pick<LinkedView, 'place' | 'placeName'>;
  isNew: boolean;
  now: { name: string; byItself?: boolean; staysHome: boolean; mayLead: boolean };
  /** "up to your limits of $2 per question and $10 per day" */
  limits: string;
  /** Nothing stops the app from spending more and more in a day. */
  isUnlimited: boolean;
  /** Its address can belong to somebody else in another network. */
  isUnsure: boolean;
  tokens: number;
  price: LinkedView['price'];
  /** Nobody else is set up on this Mac. */
  isOnlyOne: boolean;
  note: Note | null;
}

export function nameSheet(o: NameForm): Sheet {
  const { action, back: backLink, view, isNew, now, limits, isUnsure, tokens, isOnlyOne, note } = o;
  const isCompany = view.place === 'company';
  const chosen = now.byItself === undefined ? undefined : now.byItself ? 'app' : 'me';
  const may = html`${isCompany ? spendWords(o, limits) : 'Also in scheduled tasks that “Whoever has room” does.'}${isOnlyOne ? ' It is your only AI. Without this you choose it each time.' : ''}`;
  return {
    title: isNew ? 'Its name' : `Name of ${now.name}`,
    body: html`${backLink}
<div class="head"><h1>${isNew ? 'What do you want to call it?' : 'Name and choice'}</h1></div>
${noteBox(note)}
<form class="form" method="post" action="${action}">
  ${field({ name: 'name', label: 'Its name', value: now.name, required: true, hint: 'You see it in the app. To ask only this AI, write @ and this name in front of your question.' })}
  <fieldset class="part"><legend>When you leave the choice to the app</legend>
  ${radio('choice', 'me', 'Only when I choose it myself', '', chosen)}
  ${radio('choice', 'app', 'The app may choose this AI when none of the others can answer', may, chosen)}</fieldset>
  ${isUnsure ? tick('staysHome', 'This Mac never leaves my home network', now.staysHome, 'In other networks this address can belong to somebody else. Without this tick only you choose this AI, never the app. A Tailscale address is always your computer.', true) : ''}
  ${tokens >= LEAD_CONTEXT ? tick('mayLead', 'It may divide the work in a team', now.mayLead, 'Good for large models, from about 14 billion parameters.', true) : ''}
  ${isCompany ? html`<p class="quiet">${costWords({ price: o.price })}.</p>` : ''}
  ${isCompany && o.isUnlimited ? html`<p class="note look">There is no spending limit for a day. Set MAX_DAILY_COST_USD in the file .env, for example to 10.</p>` : ''}
  ${isNew ? html`<p class="quiet">The app now asks one short question to see that it works.${isCompany && canCost(o) ? ' This can cost a few cents at most.' : ''}</p>` : ''}
  <div class="btns"><button class="btn main">${isNew ? 'Link it' : 'Save'}</button></div>
</form>`,
  };
}

// --- The test, and what comes after it ---

export const testSheet = (base: string, job: { id: string; title: string }, words: string): Sheet => ({
  title: job.title,
  again: { seconds: 2 },
  body: html`<div class="head"><div class="turning" aria-hidden="true"></div><h1>${job.title}…</h1><p role="status">${words}</p></div>
<div class="btns">${act(`${base}/ais/wait/${job.id}/stop`, 'Stop')}</div>`,
});

export interface LinkedFacts extends Shown {
  /** Where AI-Collab itself opens. */
  appAt: string;
  /** Whoever links an AI in the middle of the set-up has nothing to open yet. */
  app: 'runs' | 'stands_still' | 'not_set_up';
  /** Minutes until it has read as much as it can take in at once. */
  minutes: number | null;
  /** With less it reads in three minutes at most. */
  less: Room | null;
  /** Ollama and others have more than one model at the same address. */
  another: { choice: string; name: string; address: string } | null;
  isOnlyLinked: boolean;
}

export function linkedSheet(base: string, { view, stand, appAt, app, minutes, less, another, isOnlyLinked }: LinkedFacts): Sheet {
  const { id, name, short, place, pages: n, worksInTeams } = view;
  const isOn = stand === 'on';
  const isRunning = app === 'runs';
  const where = place === 'this-mac' ? 'on this Mac' : place === 'own-network' ? `on your computer ${view.placeName}` : `at ${view.placeName}`;
  return {
    title: `${name} is linked`,
    body: html`${backToAis(base)}
<div class="head"><h1>${name} is linked</h1><p>It answers ${where}. ${costWords(view)}. It cannot search the web or use connections.</p></div>
${isOn ? '' : html`<div class="btns wide">${act(`${base}/ais/a/${id}/on`, 'Switch it on', 'main')}</div>`}
<div class="card"><h2>Ask it something</h2>
<ol><li>Open AI-Collab, here or on your phone.</li><li>Write <strong>@${short}</strong> and your question behind it, for example:</li></ol>
<pre class="words" tabindex="0">@${short} What is a good name for a cat?</pre>
${isRunning ? '' : html`<p class="note look">${app === 'stands_still'
    ? 'AI-Collab is not running. Close this page, and then type “npm start” in the same window of the Terminal.'
    : 'AI-Collab is not set up yet. Close this page and go on with step 2 of the README. Or, to use it only on this Mac for now, type “npm run build” and then “npm start” in the same window of the Terminal.'}</p>`}
<div class="btns"><a class="btn ${isOn && isRunning ? 'main' : ''}" href="${appAt}" target="_blank" rel="noreferrer noopener">Open AI-Collab</a></div>
<p class="small">The first time it asks for a code. ${isRunning ? '“npm run auth:pair” in the Terminal shows one.' : 'The Terminal shows it when AI-Collab starts, and “npm run auth:pair” shows a new one.'}</p></div>
${minutes && minutes >= 1 ? html`<div class="card"><h2>${name} takes its time</h2><p>For a short question that does not matter. When a conversation is long, it reads for about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} before it answers.</p>
${less ? html`<div class="btns">${act(`${base}/ais/a/${id}/less`, `Let it read only ${pages(less.pages)} at once`, '', { tokens: String(less.tokens) })}</div>` : ''}</div>` : ''}
${worksInTeams ? '' : html`<p class="quiet">It reads ${pages(n)} at once. That is too little for a team, so it answers alone.</p>`}
${another ? html`<div class="card"><h2>Link another one?</h2><p>${isOnlyLinked ? `A team needs two AIs. Two models of the same ${another.name} are two.` : `${another.name} may have more models.`}</p>
<div class="btns">${act(`${base}/ais/new/c/${another.choice}`, `Link another model from ${another.name}`, '', { name: another.name, address: another.address })}</div></div>` : ''}
<p><a href="${base}/ais/a/${id}">Change ${name}</a></p>`,
  };
}

// --- One of them ---

export interface AiFacts extends Shown {
  address: string;
  hasKey: boolean;
  isPriceOld: boolean;
  note: Note | null;
}

export function aiSheet(base: string, { view, stand, address, hasKey, isPriceOld, note }: AiFacts): Sheet {
  const { id, name, place, models, pages: n, short } = view;
  const at = `${base}/ais/a/${id}`;
  if (stand === 'not_here') return backupSheet(base, { view, stand }, note);
  const isCompany = place === 'company';
  const value = (what: string, words: Html | string): Html => html`<div><dt>${what}</dt><dd>${words}</dd></div>`;
  const who = models.fast === models.deep ? models.fast : `${models.fast}, with Deep ${models.deep}`;
  return {
    title: name,
    body: html`${backToAis(base)}
<div class="head"><h1>${name}</h1><p>${standOf(stand)}</p></div>
${noteBox(note)}
${stand === 'not_tested' ? html`<p class="note look">It did not answer a question yet, so nobody can choose it. Press “Test it”.</p>` : ''}
<dl class="values card">
  ${value('Where it answers', html`${whereWords(view)}${view.passesOn ? '. It passes questions on to other companies' : ''}`)}
  ${value('Address', address)}
  ${value('Model', who)}
  ${value('Reads at once', pages(n))}
  ${value('Money', html`${costWords(view)}${isPriceOld ? '. This price is old. Look at the page of the company' : ''}`)}
  ${value('In the app', html`Write @${short} in front of a question to ask only ${name}`)}
  ${value('The app may choose it by itself', view.byItself ? (view.onlyByHand ? 'No, because its address can belong to somebody else in another network' : 'Yes, when none of the others can answer') : 'No')}
</dl>
<section class="part"><h2>Change</h2><ul class="rows">
  ${linkRow(`${at}/model`, 'Model', isCompany ? 'Which model answers.' : 'Which model answers, and how much it reads at once.')}
  ${linkRow(`${at}/name`, 'Name and choice', 'How it is called, and when it is asked.')}
  ${isCompany ? linkRow(`${at}/price`, 'Price', 'What the company takes for an answer.') : ''}
  ${isCompany || hasKey ? linkRow(`${at}/key`, 'Key', 'Enter a new one.') : ''}
  ${linkRow(`${at}/address`, 'Address', 'Correct it, for example after an update of the program.')}
</ul></section>
<div class="btns wide">${act(`${at}/test`, stand === 'not_tested' ? 'Test it' : 'Test it again', stand === 'not_tested' ? 'main' : '')}
  ${stand === 'not_tested' ? '' : stand === 'off' ? act(`${at}/on`, 'Switch it on', 'main') : act(`${at}/off`, 'Switch it off')}
  <a class="btn danger-ink" href="${at}/remove">Remove</a></div>
<p class="small">To use an AI in another place, link it as a new one. Then nobody can mix them up.</p>`,
  };
}

function backupSheet(base: string, { view }: Shown, note: Note | null): Sheet {
  const { id, name } = view;
  return {
    title: name,
    body: html`${backToAis(base)}
<div class="head"><h1>${name} is not linked on this Mac</h1><p>This entry comes from a backup. Keys are never in a backup, so nothing can be asked until you link it here.</p></div>
${noteBox(note)}
<dl class="values card"><div><dt>Where it answered</dt><dd>${view.place === 'this-mac' ? 'On the Mac on which it was linked' : whereWords(view)}</dd></div><div><dt>Model</dt><dd>${view.models.fast}</dd></div></dl>
<div class="btns wide"><a class="btn main" href="${base}/ais/a/${id}/key">Link it here</a><a class="btn danger-ink" href="${base}/ais/a/${id}/remove">Remove</a></div>`,
  };
}

/** A new key, or the address and key of one that comes from a backup. */
export function aiKeySheet(base: string, { view, address, isHere, wantsKey, note }: { view: LinkedView; address: string; isHere: boolean; wantsKey: boolean; note: Note | null }): Sheet {
  const { id, name } = view;
  return {
    title: isHere ? `Key of ${name}` : `Link ${name} here`,
    body: html`${back(base, `/ais/a/${id}`, name)}
<div class="head"><h1>${isHere ? `A new key for ${name}` : `Link ${name} on this Mac`}</h1><p>${isHere ? 'The old key stays until the new one works.' : 'The app asks one short question to see that it works here.'}</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/ais/a/${id}/key">
  <p>It answers at <strong>${address}</strong>.</p>
  ${field({ name: 'key', label: 'The key', type: 'password', required: wantsKey, hint: `It is sent only to this address. ${KEPT}${wantsKey ? '' : ' Leave it empty if there is none.'}` })}
  <div class="btns"><button class="btn main">${isHere ? 'Save and test' : 'Link it here'}</button></div>
</form>`,
  };
}

export function aiAddressSheet(base: string, { view, address, hasKey, typed, note }: { view: LinkedView; address: string; hasKey: boolean; typed?: string; note: Note | null }): Sheet {
  const { id, name, place } = view;
  const what = {
    'this-mac': 'The number behind the colon may change, for example after an update.',
    'own-network': 'It may be another computer in your home network.',
    company: 'Only the part behind the name of the company may change.',
  }[place];
  return {
    title: `Address of ${name}`,
    body: html`${back(base, `/ais/a/${id}`, name)}
<div class="head"><h1>Address of ${name}</h1><p>${what} The app tests the new address before it keeps it.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/ais/a/${id}/address">
  ${field({ name: 'address', label: 'Its address', value: typed ?? address, required: true })}
  ${hasKey && place === 'own-network' ? field({ name: 'key', label: 'The key', type: 'password', hint: 'Enter it again for another computer.' }) : ''}
  <div class="btns"><button class="btn main">Save and test</button></div>
</form>`,
  };
}

/** `onlyForIt`: how many lines are remembered for this one and nobody else. */
export function removeAiSheet(base: string, { id, name }: Pick<LinkedView, 'id' | 'name'>, o: { hasKey: boolean; onlyForIt: number }): Sheet {
  const forgets = o.onlyForIt > 0 ? `${countThings(o.onlyForIt)} remembered only for it ${o.onlyForIt === 1 ? 'goes' : 'go'} too. ` : '';
  return {
    title: `Remove ${name}?`,
    body: html`${back(base, `/ais/a/${id}`, name)}
<div class="head"><h1>Remove ${name}?</h1><p>${o.hasKey ? 'Its key is deleted. ' : ''}${forgets}Answers that are there stay. Teams and tasks go on without it. This cannot be undone.</p></div>
<div class="btns wide">${act(`${base}/ais/a/${id}/remove`, 'Remove', 'danger')}<a class="btn" href="${base}/ais/a/${id}">Keep it</a></div>`,
  };
}

export const TOO_MANY = `You can link ${MAX_LINKED} AIs. Remove one that you do not need any more.`;
/** What the app sets for Ollama, and what an owner may say of another program. */
export const ROOMS_AT_HOME = [LEAST_CONTEXT, TEAM_CONTEXT, LEAD_CONTEXT, 32_768, 65_536] as const;
export const ROOMS_OF_COMPANIES = [TEAM_CONTEXT, 32_768, 131_072, 262_144, 1_000_000] as const;
