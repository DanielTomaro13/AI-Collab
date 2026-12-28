import type { RunMode } from '../../shared/types.js';

/**
 * Reads what a prompt asks Auto to do. A team run costs several model calls and minutes of
 * waiting, while an unwanted single answer costs one tap on "Escalate to Team", so only two
 * things start a team: a request addressed to the agents as a group, or a build task with
 * several distinct parts. Topic words, bullets, and length never do.
 */
export interface RouteSignals {
  /** The prompt asks the agents, as a group, to answer in this mode. */
  addressedMode: RunMode | null;
  /** A build or design task with several distinct deliverables. */
  multiPartBuild: boolean;
  /** Something hints at a team or a large task, but not clearly enough to act on. */
  uncertain: boolean;
  /** Edits, summarizes, or translates text supplied with the prompt. */
  textWork: boolean;
  /** A short request about pasted code, logs, or a stack trace. */
  aboutPaste: boolean;
  /** A short plain question. */
  question: boolean;
}

const LARGE_TASK_CHARS = 600;
const SHORT_REQUEST_CHARS = 300;
const MIN_BUILD_PARTS = 4;
const MIN_PLAN_PARTS = 4;
const MIN_PASTED_LINES = 3;
const MAX_CLAUSE_CHARS = 400;

const QUOTED_SPAN_RE = /"[^"\n]{2,}"|“[^“”\n]{2,}”|«[^«»\n]{2,}»|(?<!\w)['‘][^'‘’\n]{2,}['’](?!\w)/g;
const LIST_ITEM_RE = /^\s*(?:\d+[.)]|[-*•])\s+\S/;
const PASTED_LINE_RES = [
  /^\s*>/, // quoted reply or markup
  /^\s+at\s+\S/, // stack frames
  /^\s*File ".*", line \d+/,
  /^\s*(?:Traceback \(|Caused by:|\.{3} \d+ more)/,
  /^\s*(?:Exception in |Uncaught )?[\w.$]*(?:Error|Exception)\b(?: \[\w+\])?:/,
  /^\s*\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d/, // log timestamps
  /^\s*\[?(?:[A-Z][a-z]{2} +\d+ )?\d\d:\d\d:\d\d/,
  /^\s*\d{1,3}(?:\.\d{1,3}){3}\s/,
  /^\s*\[?(?:npm (?:ERR!|WARN|error|warn)|ERROR|WARN|WARNING|INFO|DEBUG|TRACE|FATAL)(?=[\s\]:]|$)/,
  /^(?:diff --git |index [0-9a-f]+\.\.|@@ |\+\+\+ |--- |[+-](?:\S|\s{2,}\S))/,
  /[{};]\s*$|=>|^\s*(?:\/\/|\/\*|\*\/|#include\b|<\/?[A-Za-z][^>]*>)/, // code
  /^\s*[\w.$]+\(.*\)\s*[;:{,]?\s*$|^\s*[)\]}]+[;,)]*\s*$/,
  /^\s*(?:def|class|import|from|return|const|var|public|private)\s.*[=(){}:'"]/,
  /^\s*(?:SELECT|FROM|WHERE|(?:LEFT |RIGHT |INNER )?JOIN|GROUP BY|ORDER BY|HAVING|INSERT INTO|CREATE TABLE)\b/,
  /^\s*\|.*\|\s*$|^\S+(?: {2,}\S+){2,}/, // tables
];
const LETTER_GREETING_RE = /^\s*(?:hi|hello|hey|dear)\b[^.?!\n]{0,40},/i;

const LEAD_IN =
  '(?:(?:please|pls|now|ok(?:ay)?|so|then|and|but|also|hey|hi|well|actually|instead|first|next|finally|alright|great|thanks)[,!]?\\s+)*' +
  '(?:(?:can|could|would|will) you(?: all| three| both)?\\s+|i(?:\'d like| want| need| would like) you(?: all| three)?\\s+to\\s+|go ahead and\\s+)?' +
  '(?:please\\s+)?';
const WANT = "(?:i(?:'d like| want| need| would like)|(?:can|could) i (?:get|have|hear|see)|give me|get me|get|show me|let me (?:see|hear))\\s+";
/** Words that can only mean the agents. */
const AGENTS =
  '(?:all of you|you all|each of you|the (?:rest|others?|three|two) of you|all (?:three|two) (?:of you|models|agents|ais)|' +
  '(?:each|every) (?:model|agent|ai)|all (?:of )?(?:my |the |your )?(?:models|agents|ais)|(?:different|multiple|several) (?:models|ais)|' +
  'the other (?:two )?(?:models?|agents?|ais?))';
/** Words that may also mean people, so what follows them has to read like work for the agents. */
const PEOPLE = '(?:the others|everyone(?: else)?|everybody(?: else)?|the (?:whole |full |entire |rest of the )?team|the council)';
/** Could also be things the last answer offered: "give me all three", "the other two, please". */
const COUNTED = '(?:all three|the other two)';
const CALL_ON =
  '(?:ask|get|have|let|use|poll|consult|involve|bring in|loop in|hear from|(?:check|confer|work) with)';
const PASS_TO = '(?:hand|pass|put|run) (?:this|that|it|these)(?: over)? (?:by|past|through|to)';
const OPINION = '(?:views?|opinions?|takes?|thoughts|perspectives?|input|advice|feedback)';
const DISCUSS = '(?:answer|chime in|critique|debate|discuss|look at|pitch in|review|take a look|weigh in)';
const WORK =
  `(?:${DISCUSS}|brainstorm|build|check|comment|compare|decide|design|do|draft|fix|give|handle|have a|help|look|plan|` +
  'propose|research|share|solve|suggest|take|try|vote|work|write)';
const ENDS = '(?:\\s*[,:]|\\W*$)';

const starting = (body: string): RegExp => new RegExp(`^${LEAD_IN}(?:${body})`, 'i');

const ADDRESSED_RES: RegExp[] = [
  // Sent to the group: "ask the others", "have the team take it", "run that past all of you"
  starting(`(?:let's )?(?:${CALL_ON}|${PASS_TO}|(?:give|send|take) (?:this|that|it|these) to)\\s+${AGENTS}\\b`),
  starting(
    `(?:let's )?(?:${CALL_ON}|${PASS_TO})\\s+${PEOPLE}` +
      `(?:\\s+(?:to\\s+)?${WORK}\\b|\\s+(?:about|for|how|if|on|what|whether|which)\\b|${ENDS})`,
  ),
  starting(`(?:let's )?(?:(?:ask|${PASS_TO}) ${COUNTED}\\b|(?:get|have|let) ${COUNTED}\\s+(?:to\\s+)?${WORK}\\b)`),
  starting(`${WANT}(?:to (?:hear|know|see) (?:from|what) )?${AGENTS}\\b`),
  starting(`${WANT}${PEOPLE}\\s+(?:to\\s+${DISCUSS}|on (?:this|that|it))\\b`),
  starting(`${WANT}[^.?!]{0,60}\\bfrom ${AGENTS}\\b`),
  starting(`(?:let's )?${WANT}(?:everyone|everybody|the others|the team)'?s? ${OPINION}\\b`),
  // Spoken to as a group: "all of you: ...", "can each of you ...", "everyone weigh in"
  starting(`${AGENTS}\\s*[:,]`),
  starting(`(?:(?:can|could|would|will) )?${AGENTS}\\s+(?:(?:please|can|could|should|need to)\\s+)?${WORK}\\b`),
  starting(`(?:(?:can|could|would|will) )?(?:everyone|everybody)\\s+(?:please\\s+)?${WORK}\\b`),
  starting(`(?:what|how) (?:do|does|would) ${AGENTS} (?:think|say|recommend|suggest)\\b`),
  starting(
    '(?:what|how) (?:do|does|would) (?:everyone|the others|the (?:rest of the )?team) (?:think|say|recommend|suggest)' +
      '(?:\\s+(?:of|about)\\s+(?:this|that|it|my)\\b|\\W*$)',
  ),
  // Told to cooperate: "work together on", "debate this", "split this up between you"
  starting(
    '(?:work (?:it out |on (?:this|that|it) )?(?:together(?: (?:on|to|and)\\b|\\W*$)|as a team)|team up\\b|join forces\\b|' +
      'collaborate(?: (?:on|to|and)\\b|\\W*$)|put your heads together\\b|discuss (?:this|that|it) (?:together|among(?:st)? yourselves)|' +
      `(?:split|divide) (?:this|that|it|these)(?: up)? (?:between|among(?:st)?|across) (?:you|yourselves|the team|${AGENTS})\\b)`,
  ),
  starting('debate(?: (?:this|that|it|these|those|the|whether|if|which|who|how|what|among(?:st)?|between|both)\\b|:)'),
  // Asked for by mode: "as a council", "convene a council", "I'd like a council debate"
  /^as a (?:council|team)\b(?![,:]?\s+(?:we|i|our)\b)/i,
  /^(?!(?:who|what|when|where|why|how|is|are|do|does|did|should)\b)(?!.*\b(?:we|our|us)\b).* as a (?:council|team)\W*$/i,
  starting('(?:council|debate|team) mode\\b'),
  starting('put (?:this|that|it|these) to (?:a|the) (?:council|debate|vote)\\b'),
  starting('(?:escalate|move|switch|upgrade)(?: (?:this|that|it))? to (?:a |the )?(?:full )?(?:council|team)\\b'),
  starting(
    `(?:${WANT}|(?:convene|hold|run|start|set up|assemble|have|do|use)\\s+)(?:a |the )?` +
      '(?:council|debate|(?:council|team) (?:debate|discussion|review|verdict|vote|mode|run))' +
      `(?:\\s+(?:about|between|for (?:this|that|it)|here|of|on|over|please)\\b|${ENDS})`,
  ),
  starting(
    `${WANT}(?:a )?second opinion(?:\\s+(?:and|here|please|on (?:this|that|it|your|the above)|from (?:another|the other))\\b|${ENDS})`,
  ),
];

const RELAY_RES = [
  starting('draft,? then critique\\b'),
  starting('(?:have )?one of you (?:to )?(?:drafts?|writes?)\\b.*\\b(?:another|others?|next)\\b.*\\b(?:critiques?|edits?|reviews?|refines?)\\b'),
];
const ANSWERS = '(?:answers|replies|responses|takes|versions)';
const SIDE_BY_SIDE_RE = starting(
  `(?:${WANT}|compare |put )(?:all (?:of )?)?(?:your|(?:everyone|each (?:model|agent))'s|all three) ${ANSWERS}\\b.*\\bside[- ]by[- ]side\\b|` +
    `compare your ${ANSWERS}\\b`,
);

const SEPARATE_WORDS_RE = /\b(?:side[- ]by[- ]side|separately|independently)\b/i;
const COUNCIL_WORDS_RE =
  /\b(?:council|critique|debate|discuss|(?:dis)?agree|opinions?|views?|perspectives?|thoughts|(?:a|'s|the|their|your) takes?|say|think|vote|weigh in|chime in)\b/i;
const EACH_WORDS_RE = /\b(?:each|every|hear from|you answer|(?:answers?|repl(?:y|ies)) from)\b/i;

/** Hints that only justify asking the classifier. The last three lines are "together", "everyone", and "discuss" in other languages. */
const TEAM_HINT_RE = new RegExp(
  [
    "\\blet'?s (?:all )?(?:debate|collaborate|work together|team up)\\b",
    '\\b(?:another|a different|a second|each|every) (?:model|agent|ai)\\b|\\b(?:all|multiple|several|different) (?:models|agents|ais)\\b',
    '\\b(?:ask|from|get|have|let|with) (?:antigravity|claude|gemini|grok)\\b',
    '\\bboth of you\\b|\\ball of you\\b|\\bamong(?:st)? yourselves\\b',
    '\\b(?:todos juntos|trabajen juntos|en equipo|tous ensemble|travaillez ensemble|en équipe|alle zusammen|arbeitet zusammen|im team|tutti insieme|lavorate insieme)(?!\\p{L})',
    '大家|一起|讨论|討論|辩论|辯論|团队|團隊|合作|協力|全員|みんな|皆で|一緒に|議論|チーム',
    '모두|함께|토론|협력|팀으로|все вместе|обсудите|совместно|командой|усі разом|جميعا|ناقشوا|تعاونوا|सब मिलकर|चर्चा',
  ].join('|'),
  'iu',
);

const TEXT_WORK_RE = starting(
  '(?:proof ?read|rewrite|reword|rephrase|paraphrase|summari[sz]e|translate|shorten|condense|copy ?edit|polish|tidy up|clean up|' +
    'correct|edit|fix the (?:grammar|spelling|punctuation)|check (?:my|the|this)\\b.*\\b(?:errors|grammar|mistakes|spelling|typos)|' +
    'turn (?:this|these|my)\\b.*\\binto|how (?:do|would) (?:you|i) say)\\b',
);
const QUESTION_RE =
  /^(?:please )?(?:compare|describe|explain|what(?:'?s)?|who(?:'?s)?|when|where|which|why|how|is|are|am|was|were|do|does|did|can|could|should|would|will|has|have)\b|\?\s*$/i;

const BUILD_VERB = '(?:architect|build|code|create|design|develop|implement|make (?:me )?an?|set up|ship)';
const WITHIN_OBJECT = '(?:(?!(?:about|for|from|in|inside|of|on|that|to|using|which|with)\\b)[\\w-]+\\s+)';
/** Starts building something larger than a single document, page, or function. */
const BUILD_RE = starting(
  `(?:help me (?:to )?)?${BUILD_VERB}\\s+(?!${WITHIN_OBJECT}{0,5}` +
    '(?:article|checklist|class|client|component|data model|deck|diagram|doc|document|endpoint|form|function|hook|library|list|' +
    'logo|middleware|module|outline|package|page|plan|post|presentation|quer(?:y|ies)|roadmap|schema|script|slides|' +
    'spreadsheet|summary|table|template|tests?)\\b(?!\\s*,))',
);
/** "Design and implement a <adjectives> service": two phases of work on a whole system, not on one function in it. */
const TWO_PHASE_SYSTEM_RE = starting(
  `(?:help me (?:to )?)?(?:architect|design|plan)(?:,| and|, and) (?:build|develop|implement|ship) ` +
    `${WITHIN_OBJECT}{0,6}` +
    '(?:app(?:lication)?|architecture|backend|back end|engine|infrastructure|marketplace|pipeline|platform|saas|service|system|website|workflow)s?\\b',
);
const PLAN_RE = starting(`(?:help me (?:to )?)?(?:${BUILD_VERB}|draft|organi[sz]e|plan|prepare|write)\\b`);
const BUILD_PARTS = [
  /\b(?:schema|database|data model|migrations?)\b/i,
  /\b(?:api|endpoints?|back[- ]?end|server)\b/i,
  /\b(?:ui|front[- ]?end|dashboard|web app|mobile app)\b/i,
  /\b(?:auth\w*|login|permissions|roles)\b/i,
  /\b(?:queue|workers?|background jobs?|consumers?|scheduler)\b/i,
  /\b(?:tests?|testing|docs|documentation|runbook)\b/i,
  /\b(?:deploy(?:ment)?|ci|rollout|hosting|infrastructure)\b/i,
  /\b(?:monitoring|logging|audit log|alerts?|alerting|observability|metrics)\b/i,
  /\b(?:payments?|billing|checkout|subscriptions?)\b/i,
  /\b(?:notifications?|emails?)\b/i,
  /\b(?:search|cach(?:e|ing)|rate limit\w*|retry polic(?:y|ies))\b/i,
];

interface AuthoredText {
  /** The prompt without code, logs, tables, and quotations. */
  text: string;
  pastedLines: number;
}

function readAuthoredText(prompt: string): AuthoredText {
  let pastedLines = 0;
  // Long runs of blanks carry no meaning here and make the line patterns slow.
  const compact = prompt.replace(/[^\S\n]{20,}/g, ' '.repeat(20));
  const unfenced = compact.replace(/```[\s\S]*?(?:```|$)/g, (block) => {
    pastedLines += block.split('\n').length;
    return '\n';
  });
  const kept: string[] = [];
  for (const line of unfenced.split(/\r?\n/)) {
    if (PASTED_LINE_RES.some((re) => re.test(line))) {
      pastedLines += 1;
      continue;
    }
    // A pasted letter runs to the end of the prompt; what it asks its reader is not a request to us.
    if (LETTER_GREETING_RE.test(line) && kept.some((earlier) => earlier.trim() !== '')) break;
    kept.push(line.replace(/`[^`]*`/g, ' ').replace(QUOTED_SPAN_RE, ' ').replace(/’/g, "'"));
  }
  return { text: kept.join('\n').trim(), pastedLines };
}

/** Requests sit at the start or the end of a prompt; prose between them is material to work on. */
function requestClauses(text: string): string[] {
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim() !== '');
  const [first = '', ...rest] = paragraphs;
  // "Check my essay:" introduces the material, and everything after it is the material.
  const edges = /:\s*$/.test(first) ? [first] : [first, ...rest.slice(-1)];
  return edges
    .flatMap((p) => p.split('\n'))
    .filter((line) => !LIST_ITEM_RE.test(line))
    .flatMap((line) => line.split(/(?<=[.!?;])\s+|\s+[–—-]\s+|,\s+(?=(?:(?:and )?then|i(?:'d like| want| need)|please|ask the|debate (?:it|this)|get everyone|work together)\b(?! critique))/i))
    .map((clause) => clause.trim().slice(0, MAX_CLAUSE_CHARS))
    .filter(Boolean);
}

function addressedModeOf(clause: string): RunMode | null {
  if (RELAY_RES.some((re) => re.test(clause))) return 'relay';
  if (SIDE_BY_SIDE_RE.test(clause)) return 'parallel';
  if (!ADDRESSED_RES.some((re) => re.test(clause))) return null;
  if (SEPARATE_WORDS_RE.test(clause)) return 'parallel';
  if (COUNCIL_WORDS_RE.test(clause)) return 'council';
  if (EACH_WORDS_RE.test(clause)) return 'parallel';
  return 'collaborate';
}

function listedParts(text: string): number {
  const items = text.split('\n').filter((line) => LIST_ITEM_RE.test(line)).length;
  const inline = /:\s*([^\n]+)/.exec(text)?.[1] ?? '';
  return Math.max(items, inline ? inline.split(/,\s+/).length : 0);
}

export function readRouteSignals(prompt: string): RouteSignals {
  const { text, pastedLines } = readAuthoredText(prompt);
  const allClauses = requestClauses(text);
  const textWork = allClauses[0] !== undefined && TEXT_WORK_RE.test(allClauses[0]);
  // The text to edit or translate may itself address a group, so only its introduction counts.
  const clauses = textWork ? [allClauses[0]!.split(/:\s/)[0]!] : allClauses;
  const instructions = textWork ? clauses[0]! : text;

  let addressedMode: RunMode | null = null;
  for (const clause of clauses) {
    addressedMode ??= addressedModeOf(clause);
  }

  const buildParts = BUILD_PARTS.filter((re) => re.test(instructions)).length;
  const multiPartBuild =
    !textWork &&
    (clauses.some((clause) => TWO_PHASE_SYSTEM_RE.test(clause)) ||
      (clauses.some((clause) => BUILD_RE.test(clause)) && buildParts >= MIN_BUILD_PARTS));

  const short = instructions.length <= SHORT_REQUEST_CHARS;
  const uncertain =
    TEAM_HINT_RE.test(instructions) ||
    instructions.length > LARGE_TASK_CHARS ||
    (!textWork &&
      clauses.some((clause) => PLAN_RE.test(clause)) &&
      listedParts(instructions) >= MIN_PLAN_PARTS);

  return {
    addressedMode,
    multiPartBuild,
    uncertain,
    textWork,
    aboutPaste: short && pastedLines >= MIN_PASTED_LINES,
    // A question mark says little in a script where a request for the team would go unread.
    question: short && !isMostlyNonLatin(text) && clauses.some((clause) => QUESTION_RE.test(clause)),
  };
}

const NON_LATIN_LETTER_RE = /(?!\p{Script=Latin})\p{L}/gu;

/** True when most letters are outside the Latin script, which the English keyword checks cannot read. */
export function isMostlyNonLatin(text: string): boolean {
  const other = text.match(NON_LATIN_LETTER_RE)?.length ?? 0;
  return other > 0 && other > (text.match(/\p{Script=Latin}/gu)?.length ?? 0);
}

/** Word count that also works for scripts written without spaces (about two characters per word). */
export function approximateWordCount(text: string): number {
  const unspaced = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu)?.length ?? 0;
  return text.trim().split(/\s+/).filter(Boolean).length + Math.floor(unspaced / 2);
}
