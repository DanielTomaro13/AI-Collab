import { html } from 'hono/html';
import { TOOL_LIMITS, type ToolRule } from '../../shared/connections.js';
import { KNOWN_SERVICES, NOT_POSSIBLE, type KnownService } from '../../shared/known-services.js';
import { PROVIDER_IDS } from '../../shared/types.js';
import { agentName, formatMoment, joinNames, nameAgents } from '../../shared/wording.js';
import { showHidden } from '../changes/lines.js';
import { agentMark, chevron, type Html, type Sheet } from './mac-page-frame.js';
import { leadsHere } from './safe-fetch.js';
import type { ConnectionRecord, ConnectionTool, JsonObject } from './types.js';
import { count, isUnfinished, newsInWords, newsIn, placeInWords, stateOf, toolsInWords } from './words.js';

/* What the page on the Mac shows about connections. Every link and form begins with `base`, the random part of the address. */

type Connection = ConnectionRecord;
/** What the owner typed, when a form is shown once more. Never a key. */
export type Typed = Record<string, string>;

export const back = (base: string, to = '/', words = 'Connections'): Html => html`<a class="back" href="${base}${to}">‹ ${words}</a>`;
/** What is said above a page: something went wrong, or something is done. */
export interface Note {
  words: string;
  /** `info`: only to know. Without it something went wrong. */
  kind?: 'good' | 'info';
}
export const noteBox = (note?: Note | null): Html | '' =>
  note ? html`<p class="note ${note.kind ?? 'bad'}" role="${note.kind ? 'status' : 'alert'}">${note.words}</p>` : '';
const step = (number: number): Html => html`<p class="step">Step ${number} of 3</p>`;

/** A row that leads somewhere. */
export const linkRow = (href: string, name: string, about: Html | string, tag?: Html | ''): Html => html`<li><a class="row" href="${href}">
  <span class="text"><span class="name">${name} ${tag ?? ''}</span><span class="about">${about}</span></span><span class="go">${chevron()}</span></a></li>`;

/** A button of its own form, for something that is done at once. */
export const act = (action: string, words: string, kind = '', fields: Record<string, string> = {}): Html => html`<form method="post" action="${action}">
  ${Object.entries(fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}<button class="btn ${kind}">${words}</button></form>`;

export interface Field {
  name: string;
  label: string;
  hint?: Html | string;
  value?: string;
  type?: 'text' | 'password' | 'url';
  required?: boolean;
  placeholder?: string;
}

export function field({ name, label, hint, value, type = 'text', required, placeholder }: Field): Html {
  const hintId = `${name}-hint`;
  return html`<div class="field"><label for="${name}">${label}</label>
  <input id="${name}" name="${name}" type="${type}" value="${type === 'password' ? '' : (value ?? '')}" placeholder="${placeholder ?? ''}"
    ${hint ? html`aria-describedby="${hintId}"` : ''} ${required ? 'required' : ''} autocomplete="off" autocapitalize="none" spellcheck="false">
  ${hint ? html`<p class="small" id="${hintId}">${hint}</p>` : ''}</div>`;
}

export function select(name: string, label: string, options: readonly { value: string; words: string }[], chosen: string | undefined, o: { hint?: Html | string; empty?: string } = {}): Html {
  return html`<div class="field"><label for="${name}">${label}</label>
  <select id="${name}" name="${name}" ${o.hint ? html`aria-describedby="${name}-hint"` : ''} ${o.empty === undefined ? 'required' : ''}>
  ${o.empty !== undefined ? html`<option value="">${o.empty}</option>` : options.some(({ value }) => value === chosen) ? '' : html`<option value="">Choose one</option>`}
  ${options.map(({ value, words }) => html`<option value="${value}" ${value === chosen ? 'selected' : ''}>${words}</option>`)}</select>
  ${o.hint ? html`<p class="small" id="${name}-hint">${o.hint}</p>` : ''}</div>`;
}

export const tick = (name: string, words: Html | string, checked = false, about: Html | string = '', box = false): Html => html`<label class="tick ${box ? 'box' : ''}">
  <input type="checkbox" name="${name}" value="yes" ${checked ? 'checked' : ''}><span>${words}${about ? html`<br><span class="small">${about}</span>` : ''}</span></label>`;

export const WORKSPACES_ABOUT = 'A computer of their own for your AIs, inside this Mac and closed off from it.';

// --- The start ---

export interface StartFacts {
  connections: Connection[];
  questions: number;
  note: Note | null;
}

export function startSheet(base: string, { connections, questions, note }: StartFacts): Sheet {
  return {
    title: 'Connections',
    body: html`
<div class="head"><h1>Connections</h1><p>Services that your agents may use. What you allow here holds for your phone too.</p></div>
${noteBox(note)}
${questions > 0 ? html`<a class="note look" href="${base}/questions"><span>${count(questions, 'question')} ${questions === 1 ? 'waits' : 'wait'} for your yes</span>${chevron()}</a>` : ''}
${connections.length === 0 ? nothingYet() : html`<ul class="rows">${connections.map((one) => connectionRow(base, one))}</ul>`}
<p class="btns wide"><a class="btn main" href="${base}/new">Connect a service</a></p>
<section class="part"><h2>More</h2><ul class="rows">
  ${linkRow(`${base}/found`, 'Found on this Mac', 'Bring over what you already use in Claude, Claude Code, Codex and Cursor.')}
  ${linkRow(`${base}/skills`, 'Skills and plugins', 'Instructions and roles that somebody else wrote for agents.')}
  ${linkRow(`${base}/phone`, 'Let a phone say yes', 'Answer the questions of your agents with Face ID, wherever you are.')}
  ${linkRow(`${base}/ais`, 'Other AIs', 'Ollama, LM Studio, DeepSeek, Qwen and others can answer too.')}
  ${linkRow(`${base}/workspaces`, 'Workspaces', WORKSPACES_ABOUT)}
</ul></section>
<p class="small">Other apps call these connectors, MCP servers or plugins.</p>
<div class="btns">${act(`${base}/close`, 'Close this page', 'ghost')}<span class="small">It also closes by itself after 30 minutes without use.</span></div>`,
  };
}

const nothingYet = (): Html => html`<div class="card"><h2>Nothing is connected yet</h2>
<p class="quiet">With a connection your agents can look things up in a service such as Notion or Linear, and change something there once you said yes. You choose which of its tools they get, and which of them ask you first.</p></div>`;

function connectionRow(base: string, connection: Connection): Html {
  const { id, name, agents, tools } = connection;
  const state = stateOf(connection);
  const isBegun = isUnfinished(connection);
  const more = isBegun ? [] : [toolsInWords(tools), agents.length > 0 ? nameAgents(agents) : 'no agent may use it'];
  const about = html`<span class="state ${state.tone}">${state.words}</span>${more.length > 0 ? html`<br>${more.join(' · ')}` : ''}
    ${!isBegun && newsIn(tools).length > 0 ? html`<br>${newsInWords(connection)}` : ''}`;
  return linkRow(`${base}/c/${id}`, name, about);
}

// --- Choosing a service ---

export function chooseSheet(base: string, connections: readonly Connection[], note: Note | null): Sheet {
  const isThere = (service: KnownService): boolean => connections.some((one) => one.service === service.key && !isUnfinished(one));
  const row = (service: KnownService): Html => html`<li><button class="row" name="service" value="${service.key}">
    <span class="text"><span class="name">${service.name} ${isThere(service) ? html`<span class="tag">Connected</span>` : ''}</span>
    <span class="about">${service.about}${service.seen === 'answers' ? '' : html` <span class="small">Not tried yet by us.</span>`}</span></span>
    <span class="go">${chevron()}</span></button></li>`;
  return {
    title: 'Connect a service',
    body: html`${back(base)}
<div class="head"><h1>Connect a service</h1><p>You sign in there yourself. Then you choose its tools and who may use them.</p></div>
${noteBox(note)}
<section class="part"><h2>Services</h2><form method="post" action="${base}/new/known"><ul class="rows">${KNOWN_SERVICES.map(row)}</ul></form></section>
<section class="part"><h2>Something else</h2><ul class="rows">
  ${linkRow(`${base}/new/address`, 'Another address', 'A service that gave you an address, or one in your home network.')}
  ${linkRow(`${base}/new/program`, 'A program on this Mac', 'It runs here, for example to read one of your folders.')}
  ${linkRow(`${base}/found`, 'Found on this Mac', 'What you already use in other apps.')}</ul></section>
<section class="part"><h2>Not possible at the moment</h2><ul class="quiet">${NOT_POSSIBLE.map(({ name, why }) => html`<li>${name}: ${why}</li>`)}</ul></section>`,
  };
}

export function addressSheet(base: string, typed: Typed = {}, note: Note | null = null): Sheet {
  return {
    title: 'Another address',
    body: html`${back(base, '/new', 'Connect a service')}
<div class="head"><h1>Another address</h1><p>Other apps call these MCP servers. Connect only what you trust: your agents read what it says.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/new/address">${typed.plugin ? html`<input type="hidden" name="plugin" value="${typed.plugin}">` : ''}
  ${field({ name: 'address', label: 'Its address', type: 'text', value: typed.address, required: true, placeholder: 'https://…', hint: 'The service shows it on its help page. If there is a key in it, the key stays in a file of its own on this Mac.' })}
  ${field({ name: 'name', label: 'What do you want to call it?', value: typed.name, hint: 'You can leave this empty.' })}
  ${tick('home', 'It is in my home network', typed.home === 'yes', 'Then the address may begin with http:// and lead to a device at home or to this Mac.')}
  <div class="btns"><button class="btn main">Connect</button></div>
</form>`,
  };
}

// --- Signing in, or a key ---

export interface SignInFacts {
  url: string;
  signInAt: string;
  keyGoesTo: string;
}

/** Services that the app knows say themselves whether they give keys. */
const orKey = (base: string, { id, service }: Connection): Html | '' => (service ? '' : html`<a class="btn" href="${base}/c/${id}/key">I have a key instead</a>`);

export function signInSheet(base: string, connection: Connection, facts: SignInFacts, isFirst: boolean): Sheet {
  const { id, name } = connection;
  return {
    title: `Sign in to ${name}`,
    body: html`${back(base, isFirst ? '/new' : `/c/${id}`, isFirst ? 'Connect a service' : name)}
<div class="head">${isFirst ? step(1) : ''}<h1>You go to ${name} now</h1><p>Choose there what your agents may see. Your sign-in stays on this Mac. Agents never get it.</p></div>
<div class="card"><p>You sign in at <strong>${facts.signInAt}</strong>.<br>The key goes to <strong>${facts.keyGoesTo}</strong>.</p>
<p class="small">Do these names not look like ${name}? Then stop here.</p></div>
<div class="btns wide"><a class="btn main" href="${facts.url}" rel="noreferrer">Go to ${name}</a>${orKey(base, connection)}</div>
<p class="small">When you are done there, you come back to this page by yourself.</p>`,
  };
}

/** Before a sign-in that is made once more, and when an old page is opened again. */
export function signInAgainSheet(base: string, connection: Connection, note: Note | null): Sheet {
  const { id, name } = connection;
  return {
    title: `Sign in to ${name}`,
    body: html`${back(base, `/c/${id}`, name)}
<div class="head"><h1>Sign in to ${name}</h1><p>The app first asks ${name} where to sign in, and shows you the address.</p></div>
${noteBox(note)}
<div class="btns wide">${act(`${base}/c/${id}/sign-in`, 'Go on', 'main')}${orKey(base, connection)}</div>`,
  };
}

export interface KeyForm {
  name: string;
  action: string;
  back: Html;
  /** Who gets the key. */
  goesTo: string;
  help?: KnownService['keyHelp'];
  /** The service is not one the app knows, so it may want the key under another name. */
  mayName?: boolean;
  isFirst: boolean;
  typed?: Typed;
  note?: Note | null;
}

export function keySheet({ name, action, back: backLink, goesTo, help, mayName, isFirst, typed = {}, note = null }: KeyForm): Sheet {
  return {
    title: `Key for ${name}`,
    body: html`${backLink}
<div class="head">${isFirst ? step(1) : ''}<h1>${name} works with a key</h1><p>The key stays on this Mac, in a file that only you can read. Agents never get it.</p></div>
${noteBox(note)}
${help ? html`<div class="card"><h2>Where you get it</h2><ol>${help.steps.map((words) => html`<li>${words}</li>`)}</ol>
<p><a class="btn" href="${help.link}" target="_blank" rel="noreferrer noopener">Open ${name} in a new tab</a></p></div>` : ''}
<form class="form" method="post" action="${action}">
  ${field({ name: 'key', label: 'The key', type: 'password', required: true, hint: html`It goes only to <strong>${goesTo}</strong>.` })}
  ${mayName ? html`<details><summary>The service names a field for the key</summary>${field({ name: 'header', label: 'Name of the field', value: typed.header, placeholder: 'Authorization', hint: 'For example X-API-Key. Leave it empty when its help page says nothing about it.' })}</details>` : ''}
  <div class="btns"><button class="btn main">${isFirst ? 'Go on' : 'Save'}</button></div>
</form>`,
  };
}

/** For a connection whose address is kept with the keys, and for a program that gets keys. */
export function newKeysSheet(base: string, { id, name, kind }: Connection, fields: Field[], note: Note | null): Sheet {
  return {
    title: `Keys of ${name}`,
    body: html`${back(base, `/c/${id}`, name)}
<div class="head"><h1>Keys of ${name}</h1><p>They stay on this Mac, in a file that only you can read.${kind === 'program' ? ' Enter all of them again: the old ones are replaced.' : ''}</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/c/${id}/key">${fields.map(field)}<div class="btns"><button class="btn main">Save</button></div></form>`,
  };
}

// --- Tools ---

const RULES: [rule: ToolRule, words: string][] = [
  ['off', 'Off'],
  ['ask', 'Asks first'],
  ['free', 'Runs without asking'],
];

export const inText = (value: unknown): string => showHidden(typeof value === 'string' ? value : JSON.stringify(value, null, 2));

const readings = ({ title, description, schema }: { title: string; description: string; schema: JsonObject }): Html =>
  html`<div class="words">${inText(title)}

${inText(description || 'No description.')}</div><pre class="words" tabindex="0" aria-label="What it needs">${inText(schema)}</pre>`;

function toolCard(tool: ConnectionTool, rule: ToolRule | null): Html {
  const { digest, title, description, looks, news, before, unusable, given } = tool;
  const tag = news === 'changed' ? html`<span class="tag new">Changed</span>` : news === 'new' && rule === null ? html`<span class="tag new">New</span>` : '';
  if (unusable) {
    return html`<li class="card"><h3>${title} ${tag}</h3><p class="quiet">${unusable}</p><input type="hidden" name="rule.${digest}" value="off"></li>`;
  }
  return html`<li class="card" id="t-${digest.slice(0, 12)}"><h3>${title} ${tag}</h3>
${before ? html`<div class="beside"><div><span class="small">Before</span>${readings(before)}</div><div><span class="small">Now</span>${readings(tool)}</div></div>` : html`<p class="quiet short">${inText(description || 'The service says nothing about it.')}</p>`}
<fieldset><legend class="unseen">May agents use “${title}”?</legend><div class="choice">
  ${RULES.map(([value, words]) => html`<label><input type="radio" name="rule.${digest}" value="${value}" ${value === rule ? 'checked' : ''}>${words}</label>`)}</div></fieldset>
<div class="tool-more">${tick(`looks.${digest}`, 'Only looks things up', looks)}
${before ? '' : html`<details><summary>Everything your agents read about it</summary><p class="small">Agents know it as <code>${given}</code>.</p>${readings(tool)}</details>`}</div></li>`;
}

export interface ToolsFacts {
  /** The first look at a new connection. */
  isFirst: boolean;
  /** The owner asked to begin with this for all. */
  startWith: ToolRule;
  note: Note | null;
}

export function toolsSheet(base: string, connection: Connection, { isFirst, startWith, note }: ToolsFacts): Sheet {
  const { id, name, tools, updatedAt } = connection;
  const gone = tools.filter((tool) => tool.news === 'gone');
  const there = tools.filter((tool) => tool.news !== 'gone');
  const news = isFirst ? [] : there.filter((tool) => tool.news);
  const known = there.filter((tool) => !news.includes(tool));
  const group = (title: string, about: string, list: ConnectionTool[], ruleOf: (tool: ConnectionTool) => ToolRule | null): Html | '' =>
    list.length === 0 ? '' : html`<section class="part"><h2>${title}</h2>${about ? html`<p class="quiet">${about}</p>` : ''}<ul class="cards">${list.map((tool) => toolCard(tool, ruleOf(tool)))}</ul></section>`;
  const ruleOf = (tool: ConnectionTool): ToolRule => (tool.news ? startWith : tool.rule);
  const usable = known.filter((tool) => !tool.unusable);
  const looking = usable.filter((tool) => tool.looks);
  const toFree = looking.filter((tool) => tool.rule !== 'free');
  return {
    title: `Tools of ${name}`,
    body: html`${back(base, isFirst ? '/' : `/c/${id}`, isFirst ? 'Connections' : name)}
<div class="head">${isFirst ? step(2) : ''}<h1>${name} has ${count(there.length, 'tool')}</h1>
<p>${isFirst ? 'Every tool asks you first, until you say otherwise here.' : 'What agents may do with it, and what asks you first.'}</p></div>
${noteBox(note)}
${tools.length >= TOOL_LIMITS.tools ? html`<p class="note">No more than ${TOOL_LIMITS.tools} tools are kept. If ${name} has others, they are not here.</p>` : ''}
${there.length === 0 ? html`<p class="note">There is nothing here that agents could use.</p>` : ''}
${isFirst && usable.length > TOOL_LIMITS.hintAt ? html`<div class="note"><p>These are many. Agents choose better with fewer, and every answer uses less of your plan.</p>
<p class="btns"><a class="btn" href="${base}/c/${id}/tools?all=off">Begin with all off</a><a class="btn" href="${base}/c/${id}/tools">All ask first</a></p></div>` : ''}
<form class="form" method="post" action="${base}/c/${id}/tools">
<input type="hidden" name="basedOn" value="${updatedAt}">
${gone.length > 0 ? html`<div class="card"><h2>No longer there</h2><p>${name} does not offer ${gone.length === 1 ? 'this tool' : 'these tools'} any more: ${joinNames(gone.map(({ title }) => title))}. When you save, ${gone.length === 1 ? 'it is' : 'they are'} taken off the list.</p>
${gone.map(({ digest }) => html`<input type="hidden" name="gone.${digest}" value="yes">`)}</div>` : ''}
${news.length > 0 ? group('Look at these first', newsInWords({ name, tools: news }) ?? '', news, () => null) : ''}
${toFree.length > 0 ? html`<div class="part">${tick('freeAll', `Let ${toFree.length === 1 ? 'this one' : `these ${toFree.length}`} run without asking: ${joinNames(toFree.map(({ title }) => title))}`, false, toFree.length === 1 ? 'It only looks things up. It counts unless it is off below.' : 'They only look things up. It counts for those that are not off below.', true)}</div>` : ''}
${usable.length > 0 ? html`<p class="quiet">At first a tool counts as only looking things up when ${name} says so and its name fits, such as “search” or “list”. The app cannot check that, so correct it here.</p>` : ''}
${group('Only look things up', '', looking, ruleOf)}
${group('Can change something', '', usable.filter((tool) => !tool.looks), ruleOf)}
${group('Agents cannot use these', '', known.filter((tool) => tool.unusable), () => 'off')}
<p class="small">A service can change what a tool does without changing its description. The app cannot notice that.</p>
${there.length + gone.length > 0 ? html`<div class="stick btns"><button class="btn main">${isFirst ? 'Go on' : 'Save'}</button>${isFirst ? '' : html`<a class="btn ghost" href="${base}/c/${id}">Cancel</a>`}</div>` : ''}
</form>`,
  };
}

/** Shown once more when tools that change something would run without a question. `fields` is the whole form as it was sent. */
export function freeingSheet(base: string, { id, name }: Connection, tools: readonly ConnectionTool[], fields: Typed): Sheet {
  const one = tools.length === 1;
  return {
    title: 'Without asking?',
    body: html`${back(base, `/c/${id}/tools`, `Tools of ${name}`)}
<div class="head"><h1>Let ${one ? `“${tools[0]!.title}”` : `${tools.length} tools`} run without asking?</h1>
<p>${one ? 'It' : 'They'} can change something in ${name}. Then agents may do this without you seeing it first.</p></div>
<ul class="card marked">${tools.map(({ title, description }) => html`<li><strong>${title}</strong><br><span class="quiet short">${inText(description)}</span></li>`)}</ul>
<form method="post" action="${base}/c/${id}/tools">
${Object.entries(fields).map(([field, value]) => html`<input type="hidden" name="${field}" value="${value}">`)}
<div class="btns wide"><button class="btn main" name="sure" value="ask">${one ? 'It asks first' : 'They ask first'}</button><button class="btn danger-ink" name="sure" value="yes">Run without asking</button></div></form>`,
  };
}

// --- Who may use it, and the end ---

export function agentsSheet(base: string, { id, name, agents, updatedAt }: Connection, isFirst: boolean, note: Note | null): Sheet {
  return {
    title: `Who may use ${name}?`,
    body: html`${back(base, isFirst ? `/c/${id}/tools` : `/c/${id}`, isFirst ? `Tools of ${name}` : name)}
<div class="head">${isFirst ? step(3) : ''}<h1>Who may use ${name}?</h1><p>You can change this at any time. An agent that is not ticked never hears of ${name}.</p></div>
${noteBox(note)}
<form class="form" method="post" action="${base}/c/${id}/agents"><input type="hidden" name="basedOn" value="${updatedAt}">
<fieldset class="part"><legend class="unseen">Agents</legend>
${PROVIDER_IDS.map((agent) => html`<label class="tick box"><input type="checkbox" name="agent.${agent}" value="yes" ${agents.includes(agent) ? 'checked' : ''}>${agentMark(agent)}<span>${agentName(agent)}</span></label>`)}</fieldset>
<div class="btns wide"><button class="btn main">${isFirst ? 'Go on' : 'Save'}</button><button class="btn" name="all" value="yes">All four</button></div></form>`,
  };
}

/** `canSayYes`: a device is set up already with which the owner can switch it on. */
export function connectedSheet(base: string, { name, agents }: Connection, canSayYes: boolean): Sheet {
  return {
    title: `${name} is connected`,
    body: html`<div class="head"><h1>${name} is connected</h1><p>${nameAgents(agents)} may use it now. It is off in every conversation until you switch it on there.</p></div>
${canSayYes ? '' : html`<p class="note look">One step is left. You switch it on with Face ID, Touch ID or the code of your device, so let your phone say yes first.</p>`}
<p class="note good">When ${agents.length === 1 ? 'the agent wants' : 'one of them wants'} to do something that you did not free, you are asked first: in the conversation, and on this page.</p>
<div class="btns wide">${canSayYes ? '' : html`<a class="btn main" href="${base}/phone">Let your phone say yes</a>`}<a class="btn ${canSayYes ? 'main' : ''}" href="${base}/">Done</a><a class="btn" href="${base}/new">Connect another service</a>${canSayYes ? html`<a class="btn" href="${base}/phone">Let your phone say yes</a>` : ''}</div>`,
  };
}

// --- One connection ---

export interface ConnectionFacts {
  /** How it gets in, for the button that does it again. */
  access: 'sign_in' | 'key' | 'none';
  note: Note | null;
}

export function connectionSheet(base: string, connection: Connection, { access, note }: ConnectionFacts): Sheet {
  const { id, name, tools, agents, isOn, lookedAt } = connection;
  const at = `${base}/c/${id}`;
  const state = stateOf(connection);
  const isBegun = isUnfinished(connection);
  const needsYou = connection.problem?.kind === 'sign_in';
  const news = isBegun ? null : newsInWords(connection);
  const again = access === 'sign_in' ? html`<a class="btn ${needsYou ? 'main' : ''}" href="${at}/sign-in">Sign in again</a>` : access === 'key' ? html`<a class="btn ${needsYou ? 'main' : ''}" href="${at}/key">${needsYou ? 'Enter the key again' : 'Change the key'}</a>` : '';
  return {
    title: name,
    body: html`${back(base)}
<div class="head"><h1>${name}</h1><p><span class="state ${state.tone}">${state.words}</span></p></div>
${noteBox(note)}
${news ? html`<a class="note look" href="${at}/tools"><span>${news}</span>${chevron()}</a>` : ''}
${isBegun ? html`<div class="card"><p>You began to connect ${name}. No agent can use it yet.</p><div class="btns wide">
  ${tools.length > 0 ? html`<a class="btn main" href="${at}/tools">Go on</a>` : act(`${at}/look`, 'Go on', 'main')}<a class="btn danger-ink" href="${at}/remove">Remove</a></div></div>`
    : html`<ul class="rows">
  ${linkRow(`${at}/tools`, 'Tools', toolsInWords(tools))}
  ${linkRow(`${at}/agents`, 'Who may use it', agents.length > 0 ? nameAgents(agents) : 'No agent')}</ul>
<div class="btns wide">${again}${act(`${at}/look`, 'Look for changes')}${isOn ? act(`${at}/off`, 'Switch off') : act(`${at}/on`, 'Switch on', needsYou ? '' : 'main')}<a class="btn danger-ink" href="${at}/remove">Remove</a></div>`}
<section class="part"><h2>About it</h2>${aboutIt(connection)}
${lookedAt ? html`<p class="small">Its tools were last looked at ${formatMoment(lookedAt)}. The app also looks at them whenever it uses the connection.</p>` : ''}</section>`,
  };
}

function aboutIt({ target, fromPlugin }: Connection): Html {
  const from = fromPlugin ? html`<p>It came with “${fromPlugin}”.</p>` : '';
  if ('url' in target) {
    const { host } = new URL(target.url);
    if (leadsHere(target.url)) return html`<p>On this Mac. The program at <strong>${host}</strong> gets what agents ask there.</p>${from}`;
    return html`<p>At <strong>${host}</strong>${target.atHome ? ', in your home network' : ''}. What agents ask there leaves this Mac.</p>${from}`;
  }
  return html`<p>A program on this Mac: <strong>${placeInWords({ target })}</strong>.<br>${programLimits(target.folder, target.internet)}</p>
<p class="small">To use another version or folder, remove it and connect it again.</p>${from}`;
}

export const programLimits = (folder: string | undefined, internet: boolean): Html => html`${folder ? html`It can read: <strong>${folder}</strong>. It can't see your other files or AI-Collab's data.` : "It can't see your files or AI-Collab's data."}<br>
${internet ? 'It can reach the internet, and the app cannot limit where to.' : "It can't reach the internet."}`;

/** `tasksPause`: what becomes of the scheduled tasks that use it, or nothing. */
export function removeSheet(base: string, { id, name, kind }: Connection, tasksPause: string): Sheet {
  return {
    title: `Remove ${name}?`,
    body: html`${back(base, `/c/${id}`, name)}
<div class="head"><h1>Remove ${name}?</h1><p>No agent can use it any more, in any conversation. ${tasksPause && `${tasksPause} `}${kind === 'program' ? 'The program, what it stored and its keys are' : 'Its key or sign-in is'} deleted from this Mac.</p></div>
<p class="quiet">${kind === 'program' ? '' : `Nothing is deleted at ${name} itself. `}What was done with it stays written down in your conversations.</p>
<div class="btns wide">${act(`${base}/c/${id}/remove`, 'Remove', 'danger')}<a class="btn" href="${base}/c/${id}">Keep it</a></div>`,
  };
}

// --- Waiting, and pages that say one thing ---

export const waitSheet = (base: string, job: { id: string; title: string; hint: string }): Sheet => ({
  title: job.title,
  again: { seconds: 2 },
  body: html`<div class="head"><div class="turning" aria-hidden="true"></div><h1 role="status">${job.title}…</h1><p>${job.hint}</p></div>
<div class="btns">${act(`${base}/wait/${job.id}/stop`, 'Stop')}</div>`,
});

/** Whoever comes here in the middle of the set-up of the app has nothing to open yet. */
export type AppNow = 'runs' | 'stands_still' | 'not_set_up';
export const notRunning = (app: AppNow): Html | '' => (app === 'runs' ? '' : html`<p class="note look">${app === 'stands_still'
  ? 'AI-Collab is not running. Close this page, and then type “npm start” in the same window of the Terminal.'
  : 'AI-Collab is not set up yet. Close this page and go on with step 2 of the README. Or, to use it only on this Mac for now, type “npm run build” and then “npm start” in the same window of the Terminal.'}</p>`);

export const saySheet = (title: string, words: Html | string): Sheet => ({ title, body: html`<div class="head"><h1>${title}</h1><p>${words}</p></div>` });
