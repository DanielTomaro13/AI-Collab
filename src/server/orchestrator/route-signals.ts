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

/** "you two", "you guys": spoken to as a group. */
const YOU_GROUP = 'you (?:all|both|guys|lot|three|two)';
const YOU_ANY = `(?:${YOU_GROUP}|you)`;
const LEAD_IN =
  '(?:(?:please|pls|now|ok(?:ay)?|so|then|and|but|also|hey|hi|well|actually|instead|first|next|finally|alright|great|thanks)[,!]?\\s+)*' +
  '(?:(?:all|everybody|everyone|folks|guys|team)\\s*[,!]\\s+)?' +
  `(?:(?:can|could|would|will) ${YOU_ANY}\\s+|i(?:'d like| want| need| would like) (?:to see )?${YOU_ANY}\\s+(?:to\\s+)?|` +
  `${YOU_GROUP}\\s+(?:(?:all|can|could|must|need to|please|should)\\s+)*|go ahead and\\s+)?` +
  '(?:please\\s+)?(?:all\\s+)?';
const WANT = "(?:i(?:'d like| want| need| would like)|(?:can|could) i (?:get|have|hear|see)|give me|get me|get|show me|let me (?:see|hear))\\s+";
/** Nothing more follows, apart from the question itself after a colon. */
const ENDS = '(?:\\s*:|,?(?:\\s+(?:first|instead|now|please|too))*\\W*$)';

/** Words that can only mean the agents. */
const YOU =
  '(?:(?:all|each) of you|you (?:all|lot|three|two)|the (?:rest|others?|three|two) of you|all (?:three|two) of you)\\b';
/** "The models" are the ones in this app; "different models" may be cars. */
const THE_MODELS =
  '(?:(?:all (?:of )?)?(?:my|our|the|these|your) (?:(?:other|other two|three|two) )?(?:models|agents|ais)|' +
  'all (?:three|two) (?:models|agents|ais)|the other (?:model|agent|ai))(?!\\s+(?:at|for|from|in|of|with)\\b)';
const MODELS =
  `(?:${THE_MODELS}|(?:(?:each|every) (?:model|agent|ai)|(?:all|different|multiple|other|several) (?:models|agents|ais))` +
  '(?!\\s+(?:at|for|from|in|of|with)\\b))';
/** Words that usually mean people, so what follows them has to read like work for the agents. */
const THE_TEAM = '(?:the others|the (?:whole |full |entire |rest of the )?team)';
const EVERYONE = '(?:everyone(?: else)?|everybody(?: else)?)';
/** Could also be things the last answer offered: "give me all three", "the other two, please". */
const COUNTED = '(?:all three|the other two)';

const CONSULT = '(?:ask|poll|consult|involve|bring in|loop in|hear from|(?:check|confer) with)';
const CALL_ON = `(?:${CONSULT}|get|have|let|use)`;
const PASS_TO = '(?:hand|pass|put|run) (?:this|that|it|these)(?: over)? (?:by|past|through|to)';
const VIEW = '(?:views?|opinions?|takes?|thoughts|perspectives?)';
const OPINION = `(?:${VIEW}|input|advice|feedback)`;
const THIS = '(?:this|that|it|these|those)\\b';

/** Verbs that describe working or judging as a group. */
const JOIN =
  '(?:(?:argue|brainstorm|chime in|collaborate|compare notes|confer|debate|deliberate|discuss|pitch in|team up|vote on|weigh in|' +
  'have a (?:go|look)|take a look|put (?:your|their) heads together|' +
  'work (?:on (?:this|that|it) )?(?:as a (?:group|team)|together|with each other))\\b(?!\\s+(?:in\\b|with\\b(?! each other))))';
/** Verbs that ask for the group's view of the matter in hand, however widely "everyone" is meant. */
const LOOK_AT_THIS =
  '(?:(?:chime in|pitch in|weigh in|have a (?:go|look)|take a look)\\b|' +
  `(?:answer|check|comment on|critique|debate|discuss|help with|look at|review|vote on|(?:collaborate|work)(?: together)? on) ${THIS})`;
const WORK_ON_THIS =
  `(?:${LOOK_AT_THIS}|(?:check|decide|do|draft|fix|handle|help with|plan|research|review|solve|tackle|take|try|work (?:on|out)|write) ` +
  `(?:${THIS}|my\\b|whether\\b|your\\b))`;
const PRODUCE =
  '(?:(?:answer|compare|critique|decide|design|draft|plan|propose|research|review|solve|suggest|write)\\b(?!\\s+(?:for|in|to)\\b)|' +
  '(?:build|create|give|make|tell) (?:me|us|this|that|it|an?|the)\\b)';
/** Any verb will do once the agents are addressed directly. */
const WORK =
  '(?:answer|chime in|critique|debate|discuss|pitch in|review|weigh in|brainstorm|build|check|comment|compare|decide|design|do|draft|' +
  'fix|give|handle|have a|help|look|plan|propose|research|share|solve|suggest|take|try|vote|work|write)\\b';
const THEY_THINK = "(?:what|how) (?:they|you)(?:'d| all| each| would)*\\s+(?:do|feel|make|recommend|say|suggest|think)\\b";

const starting = (body: string): RegExp => new RegExp(`^${LEAD_IN}(?:${body})`, 'i');

const ADDRESSED_RES: RegExp[] = [
  // Sent to the group: "ask the others", "have the agents debate it", "run that past the whole team"
  starting(`(?!have you\\b)(?:let's )?(?:${CALL_ON}|${PASS_TO}|(?:give|send|take) (?:this|that|it|these) to)\\s+${YOU}`),
  starting(
    `(?:let's )?(?:${CALL_ON}\\s+(?:${MODELS}|${THE_TEAM})|(?:get|have|let)\\s+${COUNTED})\\s+(?:to\\s+)?(?:${JOIN}|${WORK_ON_THIS}|${PRODUCE})`,
  ),
  starting(`(?:let's )?${CALL_ON}\\s+${EVERYONE}\\s+(?:to\\s+)?(?:${JOIN}|${LOOK_AT_THIS})`),
  starting(`(?:let's )?${CONSULT}\\s+(?:${MODELS}|${THE_TEAM}|${EVERYONE}|the council)${ENDS}`),
  starting(`(?:let's )?(?:use|get) the (?:whole |full |entire )?(?:council|team)${ENDS}`),
  starting(`(?:let's )?${CONSULT}\\s+(?:${MODELS}|${THE_TEAM}|${EVERYONE}|the council)\\s+(?:${THEY_THINK}|about ${THIS})`),
  starting(
    `(?:let's )?${CONSULT}\\s+(?:${MODELS}|${THE_TEAM}|${EVERYONE})\\s+` +
      `(?:for (?:their|your|an?|another|some) (?:second )?${OPINION}\\b|(?:if|whether) (?:i|it|this|that|we)\\b)`,
  ),
  starting(`(?:let's )?ask\\s+(?:the others|(?:all|each|every)\\b(?: of)?(?: the| my| your)? (?:model|agent|ai)s?)\\s+(?:about|for|how|if|on|what|whether|which)\\b`),
  starting(`(?:let's )?(?:ask|${PASS_TO}) ${COUNTED}\\b`),
  starting(`(?:let's )?(?:use|have|let|get|ask) the council\\s+(?:to\\s+)?(?:${JOIN}|(?:answer|decide|review) (?:${THIS}|whether\\b))`),
  starting(`${PASS_TO}\\s+(?:${MODELS}|${THE_TEAM}|${EVERYONE}|the council)(?:${ENDS}|\\s+(?:and|for|to)\\b)`),
  starting(`(?:let's )?(?:bring |${WANT})(?:${THE_TEAM}|${EVERYONE})\\s+(?:in|on (?:this|that|it)|in on (?:this|that|it)|involved)${ENDS}`),
  // Asked for its views: "get everyone's view on", "an answer from each of you"
  starting(`${WANT}(?:to (?:hear|know|see) (?:from|what) )?(?:${YOU})(?! to (?:be|have|know)\\b)`),
  starting(`${WANT}to (?:hear|know|see) (?:from|what) (?:${MODELS}|${THE_TEAM}|${EVERYONE})\\b`),
  starting(`${WANT}(?:${MODELS}|${COUNTED}) to (?:${JOIN}|${WORK_ON_THIS}|${PRODUCE})`),
  starting(`${WANT}(?:${THE_TEAM}|${EVERYONE}|the council) to (?:${JOIN}|${LOOK_AT_THIS})`),
  starting(`${WANT}(?:each|all) of your (?:${OPINION}|answers)\\b`),
  starting(`(?:let's )?${WANT}(?:${MODELS})'?s? (?:${OPINION}|answers?)\\b`),
  starting(
    `(?:let's )?${WANT}(?:${EVERYONE}|${THE_TEAM})'?s? (?:${VIEW}(?:\\s+(?:about|on)\\b|${ENDS})|` +
      `${OPINION}(?:\\s+(?:about|on) (?:${THIS}|my\\b|whether\\b)|${ENDS}))`,
  ),
  starting(`${WANT}[^.?!]{0,60}\\bfrom ${YOU}`),
  starting(
    `(?:${WANT})?(?:(?:an?|another|different|multiple|one|separate|several|three|two) )*(?:answers?|ideas?|${OPINION}) from ` +
      `(?:${YOU}|${MODELS}|(?:${THE_TEAM}|${EVERYONE})${ENDS})`,
  ),
  starting(
    `${WANT}(?:a )?second opinion(?:\\s+(?:and|here|on (?:this|that|it|your|the above)|from (?:another|the other) (?:model|agent|ai)s?\\b(?!\\s+(?:at|from|in|of|with)\\b))\\b|${ENDS})`,
  ),
  starting(`(?:a )?second opinion(?: on (?:this|that|it))?${ENDS}`),
  // Spoken to as a group: "all of you: ...", "can each of you ...", "everyone weigh in"
  starting(`${YOU}\\s*[:,]`),
  starting(`(?:(?:all|each|every) (?:model|agent|ai)s?\\s*:|(?:council|${EVERYONE})\\s*:(?=.*(?:\\?|\\b(?:or|should|whether|which)\\b)))`),
  starting(`(?:(?:can|could|would|will) )?${YOU}\\s+(?:(?:please|can|could|should|need to)\\s+)?${WORK}`),
  starting(`(?:can|could|would|will) (?:${THE_MODELS})\\s+(?:please\\s+)?(?:${JOIN}|${LOOK_AT_THIS})`),
  starting(`(?:${MODELS})\\s+(?:must|need to|please|should)\\s+(?:${JOIN}|${LOOK_AT_THIS})`),
  starting(`(?:(?:can|could|would|will) )?(?:${EVERYONE}|${THE_TEAM})\\s+(?:please\\s+)?${LOOK_AT_THIS}`),
  starting(`(?:do|does|would) (?:${YOU}|${THE_MODELS}|the others|${EVERYONE})\\s+(?:all )?(?:dis)?agree(?:\\s+(?:on|with) (?:${THIS}|me\\b|you\\b))?\\W*$`),
  starting(`(?:what|how) (?:do|does|would) ${YOU} (?:think|say|recommend|suggest)\\b`),
  starting(
    `what (?:do|does|would) (?:(?:${THE_MODELS}|${THE_TEAM}) (?:recommend|say|suggest|think)|${EVERYONE} think)` +
      `(?:\\s+(?:about|of) (?:${THIS}|my\\b)|\\W*$)`,
  ),
  starting(`what (?:do|would) (?:${THE_MODELS}) (?:think|make) (?:about|of)\\b`),
  /^(?:hey |hi )?(?:everybody|everyone|guys|team)[,:!]? what do you (?:all )?think\b/i,
  // Told to cooperate: "work together on", "debate this", "split this up between you"
  starting(
    `work (?:(?:it out|on (?:this|that|it)) )?(?:together|with each other)(?:\\s+(?:and|on|to)\\b(?! synonyms?\\b)|${ENDS})|` +
      `team up(?:\\s+(?:and|on|to)\\b|${ENDS})|join forces(?:\\s+(?:and|on|to)\\b|${ENDS})|` +
      `collaborate(?: as a (?:group|team)| with each other)?(?:\\s+(?:and|on|to)\\b|${ENDS})|put your heads together\\b|` +
      '(?:argue|debate|decide|discuss|talk)(?: (?:this|that|it)(?: out| over)?)? (?:together|with each other|among(?:st)? yourselves|between yourselves)\\b|' +
      `(?:check|compare|confirm|debate|discuss|go over|verify) (?:this|that|it) with (?:${MODELS}|${THE_TEAM}|${EVERYONE})(?:\\s+and\\b|${ENDS})|` +
      `make (?:this|that|it) a (?:group|team) (?:effort|job|project|task)\\b|` +
      `(?:split|divide) (?:this|that|it|these)(?: up)? (?:between|among(?:st)?|across) (?:you\\b(?! (?:and|or)\\b)|yourselves\\b|the team\\b|${MODELS})`,
  ),
  starting('debate(?: (?:this|that|it|these|those|the|whether|if|which|who|how|what|among(?:st)?|between|both)\\b|:)'),
  // Asked for by mode: "as a council", "convene a council", "I'd like a council debate"
  starting(
    '(?:acting |working )?as a council(?:\\s*[:,](?!\\s*(?:i|it|our|they|we)\\b)|\\W*$|' +
      '\\s+(?:answer|debate|decide|discuss|give me|review|tell me|vote|weigh)\\b)',
  ),
  starting(
    '(?:acting |working )?as a team(?:\\s*[:,](?!\\s*(?:i|it|our|they|we)\\b)' +
      '(?!\\s*(?:are|can|do|how|is|should|what|when|where|which|why)\\b[^.?!]*\\b(?:our|us|we)\\b)|\\W*$)',
  ),
  starting(
    '(?:act|answer|approach|consider|decide|discuss|do|handle|review|run|settle|tackle|take|think|treat|work)(?: (?:about |on |through )?(?:this|that|it|these))?' +
      ` as a (?:council|group|team)(?:\\s+(?:and|on|so|then|to)\\b|,|${ENDS})`,
  ),
  starting(`${WANT}(?:this|that|it) (?:\\w+ed|done) as a (?:council|team)(?:\\s+(?:and|so)\\b|,|${ENDS})`),
  starting(
    '(?:brainstorm|build|choose|compare|create|decide|design|draft|fix|pick|plan|research|review|solve|write) ' +
      '(?![^.?!]*\\b(?:about|how|our|their|they|to|us|we|who)\\b)[^.?!]{1,80} as a (?:council|team)\\W*$',
  ),
  starting(`(?:council|debate|team) mode(?: on (?:this|that|it))?${ENDS}`),
  starting('put (?:this|that|it|these) to (?:a|the) (?:council|debate|vote)\\b'),
  starting(
    '(?:escalate|move|switch|upgrade)(?: (?:this|that|it))? to (?:a |the )?(?:full )?(?:council|team)(?: (?:debate|mode|review|run))?' +
      `(?:\\s+(?:for|on) (?:this|that|it)\\b|${ENDS})`,
  ),
  starting(
    `(?:(?:${WANT}|(?:convene|hold|run|start|set up|assemble|have|do)\\s+)(?:a |the )?` +
      '(?:council|debate|(?:council|team) (?:debate|decision|discussion|review|verdict|vote|mode|run))|use (?:a |the )?(?:council|debate|team) mode)' +
      `(?:\\s+(?:about|between (?:you|yourselves|the (?:models|agents|ais))|for (?:this|that|it)|here|on|over|please)\\b|${ENDS})`,
  ),
];

const RELAY_RES = [
  starting('draft(?: it)?,? then critique\\b'),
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
const EACH_WORDS_RE = /\b(?:each(?! other)|every|hear from|you answer|(?:answers?|repl(?:y|ies)) from)\b/i;

/**
 * Hints that only justify asking the classifier: wording close to a request for the group that the rules above do not
 * read as one. The lines after "another language" are "the other models", "together", "everyone", and "discuss".
 */
const TEAM_HINT_RE = new RegExp(
  [
    "\\blet'?s (?:all )?(?:debate|collaborate|work together|team up)\\b",
    '\\b(?:another|a different|a second|the other) (?:model|agent|ai)\\b|\\bai subscriptions\\b',
    '\\b(?:all|both|each|every|different|multiple|my|other|several|the|these|three|two|your)(?: (?:model|agent|ai)|(?: other| two| three)* (?:models|agents|ais))\\b' +
      '(?=[^.?!\\n]{0,40}\\b(?:agree|answers?|collaborate|compare|debate|decide|discuss|opinions?|review|say|suggest|think|together|views?|vote|weigh|work)\\b)',
    '\\b(?:ask|does|from|get|have|let|with|would) (?:antigravity|chatgpt|claude|codex|gemini|gpt|grok)\\b',
    '\\b(?:both|all|each) of you\\b|\\byou (?:all|guys|lot|three|two)\\b|\\bamong(?:st)? yourselves\\b|\\bthe others\\b',
    '\\b(?:have|hold) a (?:council|debate)\\b|\\bas a council\\b(?! (?:employee|house|member|tenant|worker)\\b)|\\bas a team\\b(?=\\W*$|\\s*[:,]|\\s+(?:and|on|to)\\b)|\\b(?:another|second) opinion\\b',
    // How people, animals, or parts "work together" is a topic, not a request.
    '\\bwork(?:ing)? together\\b(?<!\\b(?:did|do|does|how|why)\\b[^.?!\\n]{0,60})',
    // In another language
    '\\b(?:otros modelos|los dem[aá]s modelos|autres mod[eè]les|anderen modelle|altri modelli|outros modelos)(?!\\p{L})',
    '\\b(?:todos juntos|trabajen juntos|en equipo|tous ensemble|travaillez ensemble|en équipe|alle zusammen|arbeitet zusammen|im team|tutti insieme|lavorate insieme)(?!\\p{L})',
    '(?:其他|其它|别的|別的|所有|几个|幾個|三个|三個|各个|各個)(?:的)?(?:模型|ai)|其他人|(?:他の|ほかの|全ての|すべての|各)(?:モデル|ai)|他の人',
    '(?:다른|모든|여러|나머지) ?(?:모델|ai)|나머지|остальн|(?:все|всех|всем|други[ехм]{1,2}|кажд\\p{L}{1,3}) модел|между собой|второе мнение',
    'النماذج الأخرى|الآخرين|बाकी|(?:दूसरे|अन्य|सभी) मॉडल',
    '大家|一起|讨论|討論|辩论|辯論|团队|團隊|合作|協力|全員|みんな|皆で|一緒に|議論|チーム',
    '모두|함께|토론|협력|팀으로|все вместе|обсудите|совместно|командой|усі разом|جميعا|ناقشوا|تعاونوا|सब मिलकर|चर्चा',
  ].join('|'),
  'iu',
);
const CALLS_GROUP_RE = starting(
  `(?:let's )?(?:${CALL_ON}\\s+|${WANT})(?:${MODELS}|${THE_TEAM}|${EVERYONE}|the council)\\b(?! know\\b)`,
);

const TEXT_WORK_RE = starting(
  '(?:proof ?read|rewrite|reword|rephrase|paraphrase|summari[sz]e|translate|shorten|condense|copy ?edit|polish|tidy up|clean up|' +
    'correct|edit|fix the (?:grammar|spelling|punctuation)|check (?:my|the|this)\\b.*\\b(?:errors|grammar|mistakes|spelling|typos)|' +
    'turn (?:this|these|my)\\b.*\\binto|how (?:do|would) (?:you|i) say)\\b',
);
const QUESTION_RE =
  /^(?:please )?(?:compare|describe|explain|what(?:'?s)?|who(?:'?s)?|when|where|which|why|how|is|are|am|was|were|do|does|did|can|could|should|would|will|has|have)\b|\?\s*$/i;

const BUILD_VERB = '(?:architect|build|code|create|design|develop|implement|make (?:me )?an?|set up(?= an? )|ship)';
const WITHIN_OBJECT = '(?:(?!(?:about|for|from|in|inside|of|on|that|to|using|which|with)\\b)[\\w-]+\\s+)';
/** Starts building something larger than a single document, page, or function. */
const BUILD_RE = starting(
  `(?:help me (?:to )?)?${BUILD_VERB}\\s+(?!${WITHIN_OBJECT}{0,5}` +
    '(?:action|alerts?|article|checklist|class|client|component|config(?:uration)?|data model|deck|diagram|doc|document|e-?mail|endpoint|' +
    'flyer|form|function|hook|letter|library|list|logo|message|middleware|module|outline|package|page|plan|post|poster|presentation|' +
    'quer(?:y|ies)|roadmap|schema|script|slides|spreadsheet|summary|table|template|tests?|(?:ci|github|gitlab) workflow)\\b' +
    '(?=\\s+(?:\\w+ing|about|and|as|for|from|in|inside|of|on|that|to|using|which|with)\\b|\\s*[.:;!?(]|\\s*$))',
);
const SMALL = '(?:basic|little|mini|simple|small|tiny|toy)';
/** "Design and implement a <adjectives> service": two phases of work on a whole system, not on one function in it. */
const TWO_PHASE_SYSTEM_RE = starting(
  `(?:help me (?:to )?)?(?:architect|design|plan)(?:,| and|, and) (?:build|develop|implement|ship) ` +
    `(?!${WITHIN_OBJECT}{0,5}${SMALL}\\b)(?![^.?!]*\\b(?:assignment|coursework|homework|script)\\b)${WITHIN_OBJECT}{0,6}` +
    '(?:app(?:lication)?|architecture|backend|back end|engine|infrastructure|marketplace|pipeline|platform|saas|service|system|website|workflow)s?\\b',
);
const PLAN_RE = starting(`(?:help me (?:to )?)?(?:${BUILD_VERB}|draft|organi[sz]e|plan|prepare|set up|write)\\b`);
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

/** The first line hands over a message, an essay, or a passage to work on. */
const TEXT_NOUN_RE = new RegExp(
  '\\b(?:assignment|e-?mails?|essay|exam|homework|letter|message|msg|paragraph|reply|respond|sentence|speech|text|tone|wording)\\b|\\bspell ?check\\b|' +
    '\\b(?:in|into|the|to) (?:arabic|bengali|chinese|czech|danish|dutch|english|finnish|french|german|greek|hebrew|hindi|hungarian|indonesian|' +
    'irish|italian|japanese|korean|norwegian|polish|portuguese|punjabi|romanian|russian|spanish|swedish|thai|turkish|ukrainian|urdu|vietnamese|welsh)\\b',
  'i',
);
const POINTS_AT_TEXT_RE = /\b(?:above|attached|below|following|here|it|that|these|this)\b/i;
const STATEMENT_RE = /^(?:a|an|here(?:'s| is| are)|i(?:'m|'ve)?|it|my|our|the|there|this is|we(?:'re|'ve)?)\b/i;
const ASKS_RE = /\?|\b(?:how|what|why) (?:are|can|did|do|does|is|should|would)\b/i;

const asksFor = (text: string): boolean => ASKS_RE.test(text) || !STATEMENT_RE.test(text);
const introducesText = (line: string): boolean =>
  /:\s*$/.test(line) || TEXT_NOUN_RE.test(line) || (POINTS_AT_TEXT_RE.test(line) && asksFor(line));

function clausesOf(line: string): string[] {
  return line
    .split(
      /(?<=[.!?;])\s+|\s+[–—-]\s+|,\s+(?=(?:(?:and )?then|i(?:'d like| want| need)|please|ask the|debate (?:it|this|whether i)|draft(?: it)?,? then critique|get everyone|work together)\b(?! critique))/i,
    )
    .map((clause) => clause.trim().slice(0, MAX_CLAUSE_CHARS))
    .filter(Boolean);
}

interface RequestClauses {
  /** Written to the agents. */
  direct: string[];
  /** May belong to a message or passage the prompt asks about, which can address a group of its own. */
  supplied: string[];
}

/** Requests sit at the start or the end of a prompt; prose between them is material to work on. */
function requestClauses(text: string): RequestClauses {
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim() !== '');
  const [first = '', ...rest] = paragraphs;
  const [opening = '', ...others] = [first, ...rest.slice(-1)]
    .flatMap((p) => p.split('\n'))
    .filter((line) => line.trim() !== '' && !LIST_ITEM_RE.test(line));

  const direct: string[] = [];
  const supplied: string[] = [];
  let intoText = false;
  for (const clause of clausesOf(opening)) {
    (intoText ? supplied : direct).push(clause);
    intoText ||= TEXT_NOUN_RE.test(clause) && asksFor(clause);
  }
  (introducesText(opening) ? supplied : direct).push(...others.flatMap(clausesOf));
  return { direct, supplied };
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

/** Names the agents, so it is addressed to them even right after a passage of supplied text. */
const NAMES_AGENTS_RE = /\b(?:agents|ais|models|the others)\b|\bas a council\b|\bsecond opinion\b|\bdebate (?:it|this)\W*$/i;

export function readRouteSignals(prompt: string): RouteSignals {
  const { text, pastedLines } = readAuthoredText(prompt);
  const { direct, supplied } = requestClauses(text);
  const textWork = direct[0] !== undefined && TEXT_WORK_RE.test(direct[0]);
  // The text to edit or translate may itself address a group, so only its introduction counts.
  const clauses = textWork ? [direct[0]!.split(/:\s/)[0]!] : [...direct, ...supplied];
  const instructions = textWork ? clauses[0]! : text;

  let addressedMode: RunMode | null = null;
  let addressedInText = false;
  for (const clause of clauses) {
    const mode = addressedModeOf(clause);
    if (!mode) continue;
    if (mode === 'relay' || !supplied.includes(clause) || NAMES_AGENTS_RE.test(clause)) addressedMode ??= mode;
    else addressedInText = true;
  }

  const buildParts = BUILD_PARTS.filter((re) => re.test(instructions)).length;
  const multiPartBuild =
    !textWork &&
    (clauses.some((clause) => TWO_PHASE_SYSTEM_RE.test(clause)) ||
      (clauses.some((clause) => BUILD_RE.test(clause)) && buildParts >= MIN_BUILD_PARTS));

  const short = instructions.length <= SHORT_REQUEST_CHARS;
  const uncertain =
    addressedInText ||
    TEAM_HINT_RE.test(instructions) ||
    clauses.some((clause) => CALLS_GROUP_RE.test(clause)) ||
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
