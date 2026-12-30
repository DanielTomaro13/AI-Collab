import { html } from 'hono/html';
import { sayAlways } from '../../shared/connection-words.js';
import { mayHaveAnswered, TOOL_LIMITS, type ToolCallView } from '../../shared/connections.js';
import { agentName, formatMoment, joinNames, nameAgents } from '../../shared/wording.js';
import { AGAIN, agentMark, chevron, type Html, type Sheet } from './mac-page-frame.js';
import { act, back, noteBox, type Note } from './mac-page-views.js';
import { shownArgs } from './shown.js';
import type { CallRow } from './types.js';

/* The questions of the agents, and the number that lets a phone answer them. The words are those of the app. */

const nameOf = ({ agentId }: Pick<CallRow, 'agentId'>): string => agentName(agentId);
const kindOf = ({ looks }: Pick<CallRow, 'looks'>): string => (looks ? 'only looks something up' : 'changes something');
const titleOf = (call: CallRow): string => `${nameOf(call)} wants to use ${call.connectionName}`;
export const NOT_RUNNING = 'AI-Collab is not running, so nothing can be done now.';

export interface Question {
  call: CallRow;
  /** The title of the conversation. */
  where: string;
}

export function questionsSheet(base: string, questions: readonly Question[], o: { looksAgain: boolean; note: Note | null }): Sheet {
  return {
    title: 'Questions',
    ...(o.looksAgain ? { again: { seconds: 5, at: `${base}/questions?${AGAIN}` } } : {}),
    body: html`${back(base)}
<div class="head"><h1>Questions of your agents</h1><p>${questions.length > 0 ? 'Open one to read what would be done, and to answer.' : 'Nothing waits for your yes now.'}</p></div>
${noteBox(o.note)}
${questions.length > 0 ? html`<ul class="rows">${questions.map(({ call, where }) => html`<li><a class="row" href="${base}/questions/${call.id}">${agentMark(call.agentId)}
  <span class="text"><span class="name">${titleOf(call)}</span><span class="about">${call.title} · ${kindOf(call)}<br>In “${where}”, ${formatMoment(call.askedAt)}</span></span>
  <span class="go">${chevron()}</span></a></li>`)}</ul>` : ''}
<p class="small">${o.looksAgain ? html`This page looks again every 5 seconds. <a href="${base}/questions?still">Stop that</a>` : html`<a href="${base}/questions">Look again</a>`}</p>`,
  };
}

/** What was read for this answer already, and so could travel along. */
function whatCouldGo(call: ToolCallView, all: readonly ToolCallView[]): string[] {
  const runs = call.question?.runs ?? [call.runId];
  const others = all.filter((one) => runs.includes(one.runId) && mayHaveAnswered(one) && one.connection !== call.connection);
  const own = others.filter((one) => one.agent === call.agent);
  const from = own.length > 0 ? own : others;
  const { writers = [], hasFiles } = call.question ?? {};
  const wrote = writers.length > 0
    ? [`${nameAgents(writers)} ${writers.length === 1 ? 'has' : 'have'} written something for this question, and ${agentName(call.agent)} may have read it. Look closely at what would be sent.`]
    : [];
  if (from.length === 0 && wrote.length > 0 && !hasFiles) return wrote;
  if (from.length === 0) return [`Files of your project may have been read for this answer. Part of them could go to ${call.connection} with this.`, ...wrote];
  const places = joinNames([...new Set(from.map((one) => one.connection))]);
  return [`${agentName(from[0]!.agent)} has already read something in ${places}. Part of it could go to ${call.connection} with this.`, ...wrote];
}

function whereItGoes(addresses: readonly string[] = []): string {
  if (addresses.length === 0) return 'It would send something to an address that is not from you. Look at it closely.';
  const what = addresses.length === 1 ? 'an address that is' : 'addresses that are';
  return `It would send something to ${what} not from you: ${joinNames([...addresses])}.`;
}

export interface QuestionFacts extends Question {
  /** The same question as the app gets it, and every step of the conversation. */
  view: ToolCallView;
  all: readonly ToolCallView[];
  isRunning: boolean;
  note: Note | null;
}

/**
 * What the owner should know before a yes, beside the values themselves. The app says the same: `warningsOf` in
 * src/web/lib/tool-calls.ts, and tests/mac-page-questions.test.ts compares them.
 */
function warningsOf({ view, all }: QuestionFacts): string[] {
  const { agent, because, connection, doneBeforeAt, looks, mayBeDone, question } = view;
  const twin = all.find((one) => one.id !== view.id && one.question && one.question.digest === question?.digest);
  const webInTurn = question?.webInTurn ?? 0;
  const when = `in this conversation${doneBeforeAt ? ` at ${formatMoment(doneBeforeAt)}` : ''}.`;
  return [
    ...(because === 'secret' ? ['The text contains something that looks like a password.'] : []),
    ...(because === 'again' || doneBeforeAt
      ? [mayBeDone ? `The same may have been done already ${when} Look in ${connection} first.` : `The same was already done ${when}`]
      : []),
    ...(because === 'address' ? [whereItGoes(question?.addresses)] : []),
    ...(because === 'long' ? ['This is a lot of text for looking something up.'] : []),
    ...(because === 'mixed' ? whatCouldGo(view, all) : []),
    ...(because === 'unlisted' ? [`${connection} did not say what one of these fields does.`] : []),
    ...(webInTurn > 0 ? [`Before this, ${agentName(agent)} searched the web ${webInTurn === 1 ? 'once' : `${webInTurn} times`}.`] : []),
    ...(twin ? [`${agentName(twin.agent)} asks for exactly the same in another question.`] : []),
    ...(looks ? ['It is marked as only looking things up. AI-Collab cannot check that.'] : []),
  ];
}

const valuesOf = ({ argsJson }: CallRow): Html => {
  const values = shownArgs(argsJson);
  if (values.length === 0) return html`<p class="quiet">Nothing else is sent with it.</p>`;
  return html`<dl class="values">${values.map(([name, value]) => html`<div><dt>${name}</dt><dd class="words">${value}</dd></div>`)}</dl>`;
};

/** Everything at its full length, and the buttons at the end. It does not load itself again, so no button moves. */
export function questionSheet(base: string, facts: QuestionFacts): Sheet {
  const { call, where, isRunning, note, view } = facts;
  const isFree = view.question?.isFree;
  const warnings = warningsOf(facts);
  const at = `${base}/questions/${call.id}`;
  return {
    title: titleOf(call),
    body: html`${back(base, '/questions', 'Questions')}
<div class="head"><h1>${titleOf(call)}</h1><p><strong>${call.title}</strong> · ${kindOf(call)}<br>In the conversation “${where}”</p></div>
${noteBox(note)}
<div class="card">${valuesOf(call)}</div>
${warnings.length > 0 ? html`<ul class="note look marked">${warnings.map((line) => html`<li>${line}</li>`)}</ul>` : ''}
${isRunning ? html`<div class="btns wide">${act(at, 'Allow once', 'main', { answer: 'once', digest: call.digest })}${isFree ? '' : act(at, 'Always in this conversation', '', { answer: 'always', digest: call.digest })}${act(at, 'No', '', { answer: 'no', digest: call.digest })}</div>
${isFree ? html`<p class="small">Otherwise ${call.title} runs without asking in this conversation.</p>` : ''}
${call.untilAt ? html`<p class="small">Without your answer by ${formatMoment(call.untilAt)}, ${nameOf(call)} goes on without it.</p>` : ''}
<details><summary>No, and say why</summary><form class="form" method="post" action="${at}"><input type="hidden" name="digest" value="${call.digest}">
  <div class="field"><label for="why">Tell ${nameOf(call)} why, or what to do instead</label><input id="why" name="why" type="text" maxlength="${TOOL_LIMITS.wordsChars}" autocomplete="off"></div>
  <div class="btns"><button class="btn" name="answer" value="no">Send my no</button></div></form></details>` : html`<p class="note bad" role="alert">${NOT_RUNNING}</p>`}`,
  };
}

export function alwaysSheet(base: string, { call, where }: Question): Sheet {
  const at = `${base}/questions/${call.id}`;
  return {
    title: 'Always in this conversation?',
    body: html`${back(base, `/questions/${call.id}`, 'The question')}
<div class="head"><h1>Always in this conversation?</h1><p>${sayAlways(nameOf(call), { title: call.title, connection: call.connectionName, looks: call.looks }, `“${where}”`)}</p></div>
<div class="btns wide">${act(at, 'Yes, always here', call.looks ? 'main' : 'danger-ink', { answer: 'always', digest: call.digest, sure: 'yes' })}${act(at, 'Only this once', call.looks ? '' : 'main', { answer: 'once', digest: call.digest })}</div>`,
  };
}

// --- A phone that may say yes ---

export interface PhoneFacts {
  code: { code: string; until: number } | null;
  devices: { name: string; since: number }[];
  note: Note | null;
}

export function phoneSheet(base: string, { code, devices, note }: PhoneFacts): Sheet {
  return {
    title: 'May your phone say yes?',
    body: html`${back(base)}
<div class="head"><h1>May your phone say yes?</h1><p>When an agent wants to change something, your phone asks you, and you answer with Face ID, Touch ID or its code. You need that too to switch a connection on in a conversation. It can also let a tool run without asking, but only in one conversation. For all of them, and to connect a service, it takes this Mac.</p></div>
${noteBox(note)}
${code ? html`<div class="card"><p>Open <strong>Library &gt; Connections</strong> on your phone and enter this number there:</p><p class="code">${code.code.slice(0, 3)} ${code.code.slice(3)}</p>
<p class="small">The number works until ${formatMoment(code.until)}, for one phone.</p></div><div class="btns wide">${act(`${base}/phone`, 'Another number')}<a class="btn" href="${base}/">Done</a></div>` : html`<div class="btns">${act(`${base}/phone`, 'Show me the number', 'main')}</div>`}
<section class="part"><h2>Devices that may say yes</h2>${devices.length === 0 ? html`<p class="quiet">None yet.</p>` : html`<ul class="quiet">${devices.map(({ name, since }) => html`<li>${name}, since ${formatMoment(since)}</li>`)}</ul>
<p class="small">To take this away, sign the device out in the settings of the app.</p>`}</section>`,
  };
}
