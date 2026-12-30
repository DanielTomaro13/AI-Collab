import { TOOL_LIMITS } from '../../shared/connections.js';
import type { ProviderId } from '../../shared/types.js';
import type { GatewayTool } from './gateway.js';
import { isOpen, toolKey, type ConnectionStore } from './store.js';
import { plainName, timeOf } from './results.js';
import type { CallRow, ConnectionRecord, ConnectionTool, GatewayTurn, TurnGateway } from './types.js';

/** A tool with the connection that it belongs to, as both were when the turn began. */
export interface TurnTool extends ConnectionTool {
  connection: Pick<ConnectionRecord, 'id' | 'name'>;
}

/** Of the app itself: what came back can be longer than what the program of an agent takes over at once. */
export const READ_MORE: GatewayTool = {
  given: 'app_read_more',
  title: 'Read more',
  description: 'Shows the next part of a long answer of a tool. The last line of a part says how to go on.',
  schema: {
    type: 'object',
    properties: { call: { type: 'string', description: 'For example c_12.' }, part: { type: 'integer', description: 'From 1 on.' } },
    required: ['call', 'part'],
  },
  looks: true,
};

/** Everything that an agent reads about a tool. */
const sizeOf = ({ given, title, description, schema }: GatewayTool): number =>
  Buffer.byteLength(JSON.stringify([given, title, description, schema]));

/** Of 60,000 bytes and more agy leaves out what is too much, without a word to anybody. */
export const mostBytes = (agent: ProviderId): number => (agent === 'antigravity' ? 55_000 : TOOL_LIMITS.toolBytesInTurn);

/** `may: 'look'`: several agents are at work on the same thing, and none of them changes anything. */
function openTo(turn: GatewayTurn, store: ConnectionStore): TurnTool[] {
  const isOn = store.onIn(turn.threadId);
  const usable = store.usable().filter(({ id, agents }) => Object.hasOwn(isOn, id) && turn.connections.includes(id) && agents.includes(turn.agent));
  // Without the owner only what they agreed to beforehand is there. That they agreed to nothing counts too.
  const ceiling = turn.ceiling ?? (turn.unattended ? [] : undefined);
  return usable.flatMap(({ id, name }) =>
    (store.get(id)?.tools ?? [])
      .filter((tool) => isOpen(tool) && (tool.looks || turn.may === 'act'))
      .filter((tool) => !ceiling || ceiling.includes(`${id}:${toolKey(tool)}`))
      .sort((a, b) => (a.given < b.given ? -1 : 1))
      .map((tool) => ({ ...tool, connection: { id, name } })),
  );
}

/** The tools of a turn, sorted by connection and name. What is too much for an agent is left out, from the end. */
export function toolsOfTurn(turn: GatewayTurn, store: ConnectionStore): { tools: TurnTool[]; leftOut: TurnTool[] } {
  const tools: TurnTool[] = [];
  const leftOut: TurnTool[] = [];
  let bytes = 0;
  for (const tool of openTo(turn, store)) {
    const fits = tools.length < TOOL_LIMITS.toolsInTurn && bytes + sizeOf(tool) <= mostBytes(turn.agent);
    if (fits) bytes += sizeOf(tool);
    (fits ? tools : leftOut).push(tool);
  }
  return { tools, leftOut };
}

function doneLine({ connectionName, title, sentAt, askedAt, state }: CallRow): string {
  const line = `${plainName(connectionName)}, ${plainName(title)}, ${timeOf(sentAt ?? askedAt)}`;
  return state === 'done' ? line : `${line} (not known whether it was done)`;
}

/**
 * What the agent is told about its tools. Made anew for each round, because more was done meanwhile, and what was taken
 * away is not named any more.
 */
export function factsOf(turn: GatewayTurn, tools: readonly TurnTool[], store: ConnectionStore): TurnGateway['facts'] {
  const open = new Set(openTo(turn, store).map(({ given }) => given));
  return {
    services: [...new Set(tools.filter(({ given }) => open.has(given)).map(({ connection }) => plainName(connection.name)))],
    mayAct: turn.may === 'act',
    unattended: turn.unattended,
    done: store.changedIn(turn.runId).map(doneLine),
  };
}
