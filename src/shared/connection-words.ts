import { isToolOn, TOOL_LIMITS, type ToolNews, type ToolView } from './connections.js';
import type { ScheduleView } from './schedules.js';
import type { ProviderId } from './types.js';
import { joinNames } from './wording.js';

/* What the app and the page on the Mac both say about a connection. */

/** Why these cannot be on together, or null. The one agent that would have the most tools counts, asked for or not. */
export function sayNoRoom(connections: readonly { agents: readonly ProviderId[]; tools: readonly Pick<ToolView, 'rule' | 'news' | 'unusable'>[] }[]): string | null {
  const agents = new Set(connections.flatMap((connection) => connection.agents));
  const most = Math.max(0, ...[...agents].map((agent) =>
    connections.filter((connection) => connection.agents.includes(agent)).reduce((sum, { tools }) => sum + tools.filter(isToolOn).length, 0)));
  return most > TOOL_LIMITS.toolsInTurn ? `That would be ${most} tools, ${TOOL_LIMITS.toolsInTurn} is the most. Switch some off on your Mac.` : null;
}

/** `2 scheduled tasks use it and will pause.`, before a connection is switched off or removed. Empty: none does. */
export function sayTasksPause(tasks: readonly Pick<ScheduleView, 'state' | 'task'>[], connection: string): string {
  const count = tasks.filter(({ state, task }) => state === 'on' && task.connections?.includes(connection)).length;
  if (count === 0) return '';
  return count === 1 ? '1 scheduled task uses it and will pause.' : `${count} scheduled tasks use it and will pause.`;
}

const tools = (n: number, kind = ''): string => `${n.toLocaleString('en-US')} ${kind}tool${n === 1 ? '' : 's'}`;

/**
 * "Notion changed 1 tool and has 2 new tools. They are off until you have looked at them." `where` is the place for
 * that when it is not the one where this stands. Null when nothing is new.
 */
export function sayNews(name: string, all: readonly { news?: ToolNews }[], where = ''): string | null {
  const [changed, fresh, gone] = (['changed', 'new', 'gone'] as const).map((kind) => all.filter(({ news }) => news === kind).length) as [number, number, number];
  const parts = [
    ...(changed ? [`changed ${tools(changed)}`] : []),
    ...(fresh ? [`has ${tools(fresh, 'new ')}`] : []),
    ...(gone ? [`no longer has ${tools(gone)}`] : []),
  ];
  if (parts.length === 0) return null;
  const waiting = changed + fresh;
  const off = waiting === 1 ? ` It is off until you have looked at it${where}.` : ` They are off until you have looked at them${where}.`;
  return `${name} ${joinNames(parts)}.${waiting > 0 ? off : ''}`;
}

/**
 * What "Always in this conversation" allows, and when the owner is asked all the same: `needsYes` and `oddities` in
 * src/server/connections/calls.ts.
 */
export function sayAlways(who: string, call: { title: string; connection: string; looks: boolean }, where = 'this conversation'): string {
  const { title, connection, looks } = call;
  const field = `a field that ${connection} did not describe`;
  const still = looks
    ? `when that holds something like a password, an address that you did not name, ${field}, or a lot of text.`
    : `when that holds something like a password, a mail address that you did not name, or ${field}, and before the same change is made again.`;
  return `${who} and the others may then use ${title} in ${where} without asking, whatever it sends. You are still asked ${still}`;
}
