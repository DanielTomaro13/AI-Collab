import {
  PROVIDER_IDS,
  type MessageRecord,
  type ProviderId,
  type RunRecord,
  type WorkItemRecord,
} from '../../shared/types.js';
import { FOLDER_AWAY } from '../../shared/errors.js';
import { AGENT_META, describeFailure, joinNames } from './format.js';
import { plainDetail } from './readable.js';
import { buildTeamSections, isGivenUp } from './team.js';

type Kind = MessageRecord['kind'];

/** Work an agent did not finish, and what came of it. */
interface Gap {
  message: MessageRecord;
  then: string;
}

const nameOf = (id: ProviderId) => AGENT_META[id].name;
const named = (ids: ProviderId[]) => joinNames(PROVIDER_IDS.filter((id) => ids.includes(id)).map(nameOf));

/** `You stopped Grok.`, or what kept it from its work. */
function describeEnd(message: MessageRecord): string {
  const name = nameOf(message.agentId!);
  if (message.status === 'aborted') return `You stopped ${name}.`;
  if (message.status === 'interrupted') return `${name} was cut off by a restart.`;
  const why = describeFailure(message.errorCode, name);
  return why === describeFailure(null, name) ? `${name} could not finish.` : why;
}

/** The last try of each agent at one kind of work, where that did not get through. */
function listGivenUp(messages: readonly MessageRecord[], kind: Kind): MessageRecord[] {
  const last = new Map<ProviderId, MessageRecord>();
  for (const m of messages) if (m.kind === kind) last.set(m.agentId!, m);
  return [...last.values()].filter(isGivenUp);
}

const listDone = (messages: readonly MessageRecord[], kind: Kind): ProviderId[] =>
  messages.filter((m) => m.kind === kind && m.status === 'completed').map((m) => m.agentId!);

/** Work that every agent does, and that goes on with the ones that got through. */
function sharedGaps(messages: MessageRecord[], kind: Kind, did: string): Gap[] {
  const done = listDone(messages, kind);
  const then = done.length > 0 ? `Only ${named(done)} ${did}.` : `Nobody ${did}.`;
  return listGivenUp(messages, kind).map((message) => ({ message, then }));
}

/** Work that one agent does, and another one when that did not work. */
function singleGaps(messages: MessageRecord[], kind: Kind, did: string, nobody: string): Gap[] {
  const done = listDone(messages, kind).at(-1);
  const then = done ? `${nameOf(done)} ${did} instead.` : nobody;
  return listGivenUp(messages, kind).map((message) => ({ message, then }));
}

function partGaps(messages: MessageRecord[], workItems: WorkItemRecord[]): Gap[] {
  return buildTeamSections(workItems, messages).sections.flatMap(({ title, drafts }) => {
    const takers = listDone(drafts, 'subtask');
    return listGivenUp(drafts, 'subtask').map((message) => ({
      message,
      then: takers[0] ? `${nameOf(takers[0])} wrote “${title}” instead.` : `“${title}” is missing.`,
    }));
  });
}

/** The agent lost the folder while it read it, and then wrote without it. */
function wroteWithoutFolder(messages: MessageRecord[], kind: Kind): boolean {
  const tries = messages.filter((m) => m.kind === kind);
  return tries.at(-1)?.status === 'completed' && tries.at(-2)?.errorDetail === FOLDER_AWAY;
}

/** What a team wrote without the folder: some of its parts, or the answer of one agent alone. */
const workWithoutFolder = (messages: MessageRecord[], workItems: WorkItemRecord[]): string[] => [
  ...buildTeamSections(workItems, messages)
    .sections.filter(({ drafts }) => wroteWithoutFolder(drafts, 'subtask'))
    .map(({ title }) => `“${title}”`),
  ...(wroteWithoutFolder(messages, 'reply') ? ['the answer'] : []),
];

const writtenAnswer = 'wrote the final answer';
const noAnswer = 'There is no final answer yet.';

/**
 * Who could not do their work in a run that has an answer anyway, and what came of that work. Null
 * when everybody took part: a run also counts as incomplete for reasons that leave nobody out.
 */
export function describeMissing(
  run: RunRecord,
  messages: MessageRecord[],
  workItems: WorkItemRecord[] = [],
): string | null {
  if (run.status !== 'completed_degraded') return null;
  const own = messages.filter((m) => m.agentId && AGENT_META[m.agentId]);
  const gaps =
    run.mode === 'council'
      ? [
          ...sharedGaps(own, 'reply', 'wrote a draft'),
          ...sharedGaps(own, 'critique', 'checked the drafts'),
          ...singleGaps(own, 'synthesis', writtenAnswer, noAnswer),
        ]
      : [
          ...singleGaps(own, 'team_plan', 'made the plan', ''),
          ...partGaps(own, workItems),
          ...sharedGaps(own, 'team_review', 'checked the work'),
          ...singleGaps(own, 'team_converge', writtenAnswer, noAnswer),
          ...singleGaps(own, 'reply', writtenAnswer, noAnswer),
        ];
  const parts = run.mode === 'collaborate' ? workWithoutFolder(own, workItems) : [];
  const folder = parts.length > 0 ? [`The project folder could not be found, so ${joinNames(parts)} came about without it.`] : [];
  if (gaps.length === 0) return folder[0] ?? plainDetail(run.errorMessage);

  // Why an agent did not finish is said once, however much of its work that was.
  const agents = [...new Set(gaps.map((gap) => gap.message.agentId!))];
  const sentences = agents.flatMap((id) => {
    const all = gaps.filter((gap) => gap.message.agentId === id);
    return [describeEnd(all.at(-1)!.message), ...all.map((gap) => gap.then)];
  });
  return [...sentences, ...folder].filter((s, i, all) => s && all.lastIndexOf(s) === i).join(' ');
}
