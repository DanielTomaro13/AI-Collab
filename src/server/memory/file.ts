import { linesFor, type MemoryLine } from '../../shared/memory.js';
import type { ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';

export const MEMORY_FILE_NAME = 'What your AIs remember.md';

function dayWriter(timeZone: string | undefined): (at: number) => string {
  const options = { day: 'numeric', month: 'long', year: 'numeric' } as const;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-GB', { ...options, timeZone });
  } catch {
    format = new Intl.DateTimeFormat('en-GB', options);
  }
  return (at) => format.format(at);
}

/** Everything that is remembered as Markdown: first the lines for all AIs, then those for one, each with its day. */
export function formatMemory(lines: readonly MemoryLine[], timeZone?: string): string {
  const day = dayWriter(timeZone);
  const part = (heading: string, own: readonly MemoryLine[]) =>
    own.length === 0 ? [] : [`## ${heading}`, own.map((line) => `- ${line.text} (${day(line.createdAt)})`).join('\n')];
  const agents = [...new Set(lines.flatMap(({ agent }) => agent ?? []))];
  const onlyFor = (agent: ProviderId) => linesFor(lines, agent).filter((line) => line.agent);
  const parts = [
    ...part('For all AIs', lines.filter(({ agent }) => agent === null)),
    ...agents.flatMap((agent) => part(`Only ${agentName(agent)}`, onlyFor(agent))),
  ];
  return `${['# What your AIs remember', ...(parts.length > 0 ? parts : ['Nothing yet.'])].join('\n\n')}\n`;
}
