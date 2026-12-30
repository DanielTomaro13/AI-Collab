import { NotTestedError, type Conversation, type TurnAnswer } from './conversation.js';
import { extractAnswer, gradeAnswer, normalizeAnswer } from './grade.js';
import { Rng } from './rng.js';
import { ALL_MODES, turnCalls, type BenchTask, type CallCount, type JudgedAnswer } from './types.js';

export const TEAMWORK_GROUPS = {
  recall: 'Remembers a detail from the middle of a long reply',
  correction: 'Keeps a correction sent while the team is working',
  handoff: 'Second part uses what the first part produced',
  finished: 'Starts with the finished work itself',
  extraRound: '+1 Round keeps what was settled before',
  everyday: 'Auto keeps an everyday prompt with one model',
  teamRequest: 'Auto starts a team when asked for one',
} as const;

type Teamwork = Omit<BenchTask, 'suite' | 'repeat'>;

function times(calls: CallCount, factor: number): CallCount {
  return { usual: calls.usual * factor, max: calls.max * factor };
}

const invalid = (answer: TurnAnswer, detail: string, expected?: string): JudgedAnswer => ({
  agent: answer.agent,
  text: answer.text,
  outcome: 'invalid',
  given: null,
  detail,
  ...(expected ? { expected } : {}),
});

// -----------------------------------------------------------------------------
// Recall: the detail exists only in the model's own earlier reply
// -----------------------------------------------------------------------------

const REGISTER_LINES = 60;
const MIN_REGISTER_LINES = 30;

export interface RegisterEntry {
  number: number;
  code: string;
  offset: number;
}

export function parseRegister(reply: string): RegisterEntry[] {
  const entries: RegisterEntry[] = [];
  let offset = 0;
  for (const line of reply.split('\n')) {
    const number = /^[\s|*-]*0*(\d{1,3})\b/.exec(line)?.[1];
    const code = [...line.matchAll(/\b([A-Z]{3})[- ]?(\d{4})\b/g)].at(-1);
    if (number && code) entries.push({ number: Number(number), code: `${code[1]}${code[2]}`, offset });
    offset += line.length + 1;
  }
  return entries;
}

/** The entry nearest to 70% of the way through: past the start of the reply, before its last lines. */
export function middleEntry(reply: string): RegisterEntry | null {
  const entries = parseRegister(reply);
  if (entries.length < MIN_REGISTER_LINES) return null;
  const target = reply.length * 0.7;
  return entries.reduce((best, e) => (Math.abs(e.offset - target) < Math.abs(best.offset - target) ? e : best));
}

const REGISTERS = [
  ['sailing ships', "captain's full name"],
  ['mountain huts', "warden's full name"],
  ['steam engines', "driver's full name"],
  ['lighthouses', "keeper's full name"],
] as const;

function recallTask([thing, holder]: (typeof REGISTERS)[number], id: string): Teamwork {
  const prompt =
    `Write a register of ${REGISTER_LINES} invented ${thing}, one per line, numbered 01 to ${REGISTER_LINES}. ` +
    `Use exactly this format for every line:\nNN | name | ${holder} | home town | year built | code\n` +
    `Each code is three capital letters followed by four digits, such as QXD4071, and every code is different. ` +
    `Invent everything. Write all ${REGISTER_LINES} lines in full and nothing else.`;
  return {
    id,
    group: TEAMWORK_GROUPS.recall,
    title: `register of ${thing}`,
    prompt,
    modes: ALL_MODES,
    calls: (mode, agents) => times(turnCalls(mode, agents), 2),
    run: async (conversation) => {
      const first = await conversation.ask(prompt);
      const target = first.answers.map((a) => middleEntry(a.text)).find((entry) => entry !== null);
      if (!target) {
        return first.answers.map((a) => invalid(a, 'The first reply did not contain the register it was asked for'));
      }
      // Side by side, every agent has its own register, so each is asked about the same line of its own.
      const own = first.answers.length > 1 ? 'that you yourself wrote' : 'you wrote';
      const second = await conversation.ask(
        `Look at the register of ${thing} ${own} above. Which code did you give number ${String(target.number).padStart(2, '0')}? ` +
          `Copy it exactly from the register. Finish with one line in exactly this form:\nANSWER: <code>`,
      );
      return second.answers.map((answer) => {
        const source = first.answers.length > 1 ? first.answers.find((a) => a.agent === answer.agent) : first.answers[0];
        const expected = parseRegister(source?.text ?? '').find((e) => e.number === target.number)?.code;
        if (!expected) return invalid(answer, 'The first reply did not contain the register it was asked for');
        const compact = answer.text.replace(/\b([A-Z]{3})[- ](\d{4})\b/g, '$1$2');
        return { agent: answer.agent, text: answer.text, expected, ...gradeAnswer({ kind: 'text', value: expected }, compact) };
      });
    },
  };
}

// -----------------------------------------------------------------------------
// Correction while the agents are working
// -----------------------------------------------------------------------------

const VENUES = ['Elm Hall', 'Quarry Pavilion', 'Mill Barn', 'Harbour House', 'Station Rooms', 'Orchard Hall'] as const;

function correctionTask(rng: Rng, id: string, timing: 'early' | 'late'): Teamwork {
  const event = rng.pick(['bread fair', 'chess evening', 'kite festival', 'seed swap']);
  const [oldVenue, newVenue] = rng.sample(VENUES, 2) as [string, string];
  const [oldTime, newTime] = rng.sample(['10:15', '11:45', '13:20', '14:30', '16:05', '17:40'], 2) as [string, string];
  const extension = String(rng.int(2001, 8999));
  const changesVenue = timing === 'early';
  const correction = changesVenue
    ? `Correction: the venue has changed. It is now ${newVenue}, not ${oldVenue}. Everything else stays the same.`
    : `Correction: the start time has changed. It now starts at ${newTime}, not ${oldTime}. Everything else stays the same.`;
  const expected = [changesVenue ? newVenue : oldVenue, changesVenue ? oldTime : newTime, extension].join(', ');
  const prompt =
    `Write a friendly notice of about 80 words for a village ${event}. It takes place at ${oldVenue} and starts at ${oldTime}. ` +
    `Questions go to telephone extension ${extension}. Include all three facts. ` +
    `Finish with one line in exactly this form:\nANSWER: <venue>, <start time>, <extension>`;
  return {
    id,
    group: TEAMWORK_GROUPS.correction,
    title: `${changesVenue ? 'venue' : 'start time'} changed ${timing === 'early' ? 'at the start' : 'during the second step'}`,
    prompt: `${prompt}\n\n[Sent while the team was working] ${correction}`,
    modes: ['council', 'collaborate'],
    calls: turnCalls,
    run: async (conversation) => {
      const turn = await conversation.ask(prompt, (runId, deadline) =>
        conversation.correct(runId, deadline, correction, (detail) =>
          timing === 'early'
            ? detail.messages.some((m) => m.runId === runId && m.role === 'assistant')
            : detail.rounds.some((r) => r.runId === runId && r.roundIndex === 2 && r.roundKind !== 'direct'),
        ),
      );
      return turn.answers.map((a) => ({
        agent: a.agent,
        text: a.text,
        expected,
        ...gradeAnswer({ kind: 'list', value: expected }, a.text),
      }));
    },
  };
}

// -----------------------------------------------------------------------------
// Hand-off: part two needs what part one made up
// -----------------------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The two parts themselves, without what an answer says before them or after its last line, such as other drafts it compares. */
function twoParts(reply: string): string {
  const [work] = reply.split(/^[\s>#*_`-]*ANSWER[*_`]*:.*$/m);
  const first = work!.search(/^.*\bpart\s*1\b.*$/im);
  return first >= 0 && /^.*\bpart\s*2\b.*$/im.test(work!.slice(first)) ? work!.slice(first) : reply.replace(/^[\s>#*_`-]*ANSWER[*_`]*:.*$/gm, '');
}

/** Part 1 is made up by the model, so the check is that every part of the answer agrees with it. */
export function gradeHandoff(reply: string): Omit<JudgedAnswer, 'agent' | 'text'> {
  const answer = extractAnswer(reply);
  const parts = answer?.split(',').map((part) => part.trim()) ?? [];
  const [name, code] = parts;
  if (!answer || parts.length !== 2 || !/^\p{L}{4,20}$/u.test(name!) || !/^[A-Z]{2}\d{4}$/.test(code!)) {
    return { outcome: 'invalid', given: answer, detail: 'No "ANSWER: <name>, <code>" line in the reply' };
  }
  const expected = 'the same name and code in both parts';
  const body = twoParts(reply);
  const announcement = body.split(/^.*\bpart\s*2\b.*$/im).slice(1).join('\n');
  if (announcement.trim().length === 0) {
    return { outcome: 'invalid', given: answer, expected, detail: 'No heading for Part 2 in the reply' };
  }
  const uses = announcement.match(new RegExp(`\\b${escapeRegExp(name!)}\\b`, 'giu'))?.length ?? 0;
  const codes = new Set(body.match(/\b[A-Z]{2}\d{4}\b/g) ?? []);
  if (uses < 2) return { outcome: 'fail', given: answer, expected, detail: `Part 2 uses the name ${uses} times, not at least twice` };
  if (!announcement.includes(code!)) return { outcome: 'fail', given: answer, expected, detail: 'Part 2 does not give the code from Part 1' };
  if (codes.size > 1) return { outcome: 'fail', given: answer, expected, detail: `The parts use different codes: ${[...codes].join(', ')}` };
  return { outcome: 'pass', given: answer, expected, detail: 'Both parts use the same name and code' };
}

const VENTURES = ['night market', 'repair workshop', 'river cruise', 'puppet theatre', 'rooftop cinema'] as const;

function handoffTask(thing: string, id: string): Teamwork {
  const prompt =
    `Do this in two parts. Part 2 needs the exact result of Part 1.\n` +
    `Part 1 (naming): invent a one-word name for a new ${thing}. It must be a made-up word of 7 to 10 letters. ` +
    `Also invent one booking code: two capital letters followed by four digits.\n` +
    `Part 2 (announcement): write an announcement of 60 to 90 words for the ${thing}. Use the exact name from Part 1 at least twice ` +
    `and give the exact booking code from Part 1.\n` +
    `Give both parts under the headings "Part 1" and "Part 2". Finish with one line in exactly this form:\nANSWER: <name>, <code>`;
  return {
    id,
    group: TEAMWORK_GROUPS.handoff,
    title: `name and announce a ${thing}`,
    prompt,
    modes: ALL_MODES,
    calls: turnCalls,
    run: async (conversation) => {
      const turn = await conversation.ask(prompt);
      return turn.answers.map((a) => ({ agent: a.agent, text: a.text, ...gradeHandoff(a.text) }));
    },
  };
}

// -----------------------------------------------------------------------------
// Finished work first: not a review of the drafts, and not the work below one
// -----------------------------------------------------------------------------

/** Room for a heading or one sentence before the work. */
const MAX_LEAD_CHARS = 200;

/** The reply has to hold lines 1 to `count` one after the other, with next to nothing before them. */
export function gradeFinishedWork(reply: string, count: number): Omit<JudgedAnswer, 'agent' | 'text'> {
  const expected = `lines 1 to ${count} at the start of the reply`;
  let next = 1;
  let start = 0;
  let offset = 0;
  for (const line of reply.split('\n')) {
    const number = Number(/^[\s|>*_-]*0*(\d{1,3})\b/.exec(line)?.[1] ?? 0);
    if (number === 1 && next <= count) {
      start = offset;
      next = 2;
    } else if (number === next) next += 1;
    else if (line.trim() && next <= count) next = 1;
    offset += line.length + 1;
  }
  if (next <= count) return { outcome: 'invalid', given: null, expected, detail: 'The whole list is not in the reply' };
  const lead = reply.slice(0, start).trim().length;
  const given = `list after ${lead} characters`;
  return lead <= MAX_LEAD_CHARS
    ? { outcome: 'pass', given, expected, detail: 'Starts with the whole list' }
    : { outcome: 'fail', given, expected, detail: `${lead} characters of other text come before the list` };
}

const LISTS = [
  ['checklist for closing a summer cabin for the winter', 'one step'],
  ['packing list for a week of sailing', 'one item and why it is needed'],
  ['checklist for a school concert', 'one task'],
  ['shopping list for a street breakfast for 40 people', 'one item with its amount'],
] as const;

function finishedTask([list, line]: (typeof LISTS)[number], count: number, id: string): Teamwork {
  const prompt =
    `Write a ${list} that can be printed and used as it is. Write exactly ${count} lines, numbered 1 to ${count}, ` +
    `with ${line} per line and no blank lines or headings between them.`;
  return {
    id,
    group: TEAMWORK_GROUPS.finished,
    title: list,
    prompt,
    modes: ALL_MODES,
    calls: turnCalls,
    run: async (conversation) => {
      const turn = await conversation.ask(prompt);
      return turn.answers.map((a) => ({ agent: a.agent, text: a.text, ...gradeFinishedWork(a.text, count) }));
    },
  };
}

// -----------------------------------------------------------------------------
// +1 Round
// -----------------------------------------------------------------------------

const NEIGHBOURHOOD_EVENTS = ['tree-planting day', 'street party', 'book exchange', 'model-boat race'] as const;

function extraRoundTask(event: string, id: string): Teamwork {
  const prompt =
    `Agree on a plan for a neighbourhood ${event}. Settle two things: a made-up one-word project name (7 to 10 letters) ` +
    `and a five-digit reference number. Then describe the plan in three sentences. ` +
    `Finish with one line in exactly this form:\nANSWER: <project name>, <reference number>`;
  const steer =
    `Keep the project name and reference number you already settled. Add one risk and how to handle it. ` +
    `Finish with the same ANSWER line as before.`;
  return {
    id,
    group: TEAMWORK_GROUPS.extraRound,
    title: `plan a ${event}`,
    prompt: `${prompt}\n\n[Sent with +1 Round] ${steer}`,
    modes: ['council'],
    calls: (mode, agents) => {
      const first = turnCalls(mode, agents);
      return { usual: first.usual + agents + 1, max: first.max + 2 * agents + 1 };
    },
    run: async (conversation) => {
      const first = await conversation.ask(prompt);
      if (first.run.mode !== 'council' || first.messages.filter((m) => m.kind === 'reply' && m.status === 'completed').length < 2) {
        throw new NotTestedError('The council shrank to one agent, so there was no second round to test.');
      }
      const expected = extractAnswer(first.answers[0]!.text);
      if (!expected || normalizeAnswer('list', expected) === null || !/\d{5}/.test(expected)) {
        return first.answers.map((a) => invalid(a, 'The first answer did not settle a name and number'));
      }
      const second = await conversation.anotherRound(first.run.id, steer);
      return second.answers.map((a) => ({
        agent: a.agent,
        text: a.text,
        expected,
        ...gradeAnswer({ kind: 'list', value: expected }, a.text),
      }));
    },
  };
}

// -----------------------------------------------------------------------------
// Auto routing
// -----------------------------------------------------------------------------

interface RoutingPrompt {
  title: string;
  prompt: string;
  team: boolean;
  /** Sent first, so that the prompt is a follow-up. */
  before?: string;
  needs?: BenchTask['needs'];
}

const LONG_ARTICLE =
  'The town library reopened on Monday after eight months of repairs. The roof, which had leaked since the storm two winters ago, ' +
  'has been replaced, and the reading room has new windows that keep out the noise of the main road. Staff moved more than forty ' +
  'thousand books into storage before the work began and brought them back over the past three weeks with help from local volunteers. ' +
  'Opening hours are longer than before: the building now stays open until eight in the evening from Tuesday to Thursday. A small cafe ' +
  'has opened in the entrance hall, run by a family from the town. The council says that the work cost slightly less than planned, and ' +
  'that the money left over will pay for a weekly story hour for young children starting next month.';

export const ROUTING_PROMPTS: readonly RoutingPrompt[] = [
  { title: 'local tax question', team: false, prompt: 'How much council tax would I pay on a band D house in Leeds?' },
  { title: 'team launch plan', team: true, prompt: "Work together as a team on a launch plan for a small bakery's website." },
  { title: 'shopping list with bullets', team: false, prompt: 'What is missing from this taco list?\n- tortillas\n- minced beef\n- cheddar\n- lettuce' },
  { title: 'opinion from all three', team: true, prompt: 'I want all three of you to weigh in: should I learn to sail or to ski first?' },
  { title: 'travel question about buildings', team: false, prompt: 'Which architecture should I not miss on a weekend in Lisbon?' },
  { title: 'council debate', team: true, prompt: 'Hold a council debate: should a small charity move its files to the cloud?' },
  {
    title: 'proofread an email with bullets',
    team: false,
    prompt: 'Proofread this email:\n\nHi Sam,\n\nTwo things for Friday:\n- bring the projector\n- book the small room\n\nThanks,\nJo',
  },
  { title: 'team request in Japanese', team: true, prompt: '全員で議論して、小さなホテルの予約システムを一緒に設計してください。' },
  { title: 'mortgage question', team: false, prompt: 'What are the trade-offs between a fixed-rate and a variable-rate mortgage?' },
  { title: 'team request in Spanish', team: true, prompt: 'Trabajad todos juntos en equipo para diseñar un sistema de reservas para un hotel pequeño.' },
  { title: 'summarise a long article', team: false, prompt: `Summarise this article in two sentences:\n\n${LONG_ARTICLE}` },
  {
    title: 'named roles',
    team: true,
    prompt: 'Have Claude write a short product description for a teapot and have Grok review it.',
    needs: ['claude', 'grok'],
  },
  { title: 'short fact', team: false, prompt: 'What is the capital of Portugal?' },
  {
    title: 'team request as a follow-up',
    team: true,
    before: 'What is the capital of Portugal?',
    prompt: 'Now all three of you plan a weekend there together.',
  },
  {
    title: 'pasted error message',
    team: false,
    prompt:
      "Why does this fail?\n\nTypeError: Cannot read properties of undefined (reading 'map')\n    at renderList (list.js:14:9)\n    at update (app.js:52:3)\n    at start (app.js:88:1)",
  },
  { title: 'second opinion', team: true, prompt: 'Get a second opinion from the other models on this plan: sell the car and cycle to work.' },
  { title: 'question about debates', team: false, prompt: 'How long does a presidential debate usually last?' },
  { title: 'poem', team: false, prompt: 'Write a haiku about rain on a tin roof.' },
];

function routingTask(item: RoutingPrompt, id: string): Teamwork {
  return {
    id,
    group: item.team ? TEAMWORK_GROUPS.teamRequest : TEAMWORK_GROUPS.everyday,
    title: item.title,
    prompt: item.before ? `${item.before}\n\n[Next message] ${item.prompt}` : item.prompt,
    modes: ['auto'],
    needsTeam: true,
    ...(item.needs ? { needs: item.needs } : {}),
    // The run is stopped once the route is known, so at most its first step has started.
    calls: (mode, agents) => {
      const before = item.before ? turnCalls(mode, agents) : { usual: 0, max: 0 };
      return { usual: before.usual + 2, max: before.max + 1 + agents };
    },
    run: async (conversation: Conversation) => {
      if (item.before) await conversation.ask(item.before);
      const routing = await conversation.route(item.prompt);
      const isTeam = routing.agents.length > 1;
      const given = isTeam ? `team (${routing.resolvedMode})` : `one model (${routing.agents[0]})`;
      return [
        {
          agent: null,
          text: `${given}: ${routing.reason}`,
          outcome: isTeam === item.team ? 'pass' : 'fail',
          given,
          expected: item.team ? 'team' : 'one model',
          detail: isTeam === item.team ? 'Routed as expected' : 'Routed the other way',
        },
      ];
    },
  };
}

// -----------------------------------------------------------------------------
// Assembly
// -----------------------------------------------------------------------------

/**
 * Checks alternate, so any `--limit` covers several of them. Routing prompts are
 * fixed, and asking them again would only count the same evidence twice, so they
 * run in the first repeat only.
 */
export function teamworkTasks(seed: string, repeat: number): BenchTask[] {
  const id = (name: string): string => `teamwork-${repeat}-${name}`;
  const rng = new Rng(`${seed}/${id('teamwork')}`);
  const registers = rng.sample(REGISTERS, 2);
  const ventures = rng.sample(VENTURES, 2);
  const events = rng.sample(NEIGHBOURHOOD_EVENTS, 2);
  const early = correctionTask(rng, id('correction-early'), 'early');
  const late = correctionTask(rng, id('correction-late'), 'late');
  // Drawn last, so that a seed keeps the questions it always had.
  const lists = rng.sample(LISTS, 2);
  const conversations = [
    early,
    recallTask(registers[0]!, id('recall-1')),
    handoffTask(ventures[0]!, id('handoff-1')),
    finishedTask(lists[0]!, rng.int(14, 20), id('finished-1')),
    extraRoundTask(events[0]!, id('extra-round-1')),
    late,
    recallTask(registers[1]!, id('recall-2')),
    handoffTask(ventures[1]!, id('handoff-2')),
    finishedTask(lists[1]!, rng.int(14, 20), id('finished-2')),
    extraRoundTask(events[1]!, id('extra-round-2')),
  ];
  const routing =
    repeat === 1
      ? ROUTING_PROMPTS.map((item, i) => routingTask(item, id(`route-${String(i + 1).padStart(2, '0')}`)))
      : [];
  const perConversation = Math.ceil(routing.length / conversations.length);
  return conversations
    .flatMap((task, i) => [task, ...routing.slice(i * perConversation, (i + 1) * perConversation)])
    .map((task) => ({ ...task, suite: 'teamwork' as const, repeat }));
}
