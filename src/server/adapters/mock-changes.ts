import fs from 'node:fs';
import path from 'node:path';
import { PROVIDER_DISPLAY_NAMES } from '../../shared/wording.js';
import type { AdapterTurnRequest, ProviderId, TeamPlan } from '../../shared/types.js';

/*
 * What the mock agents do with project files, so that suggested changes can be tried out without a
 * real agent. The words of the message decide: "change src/cart.js", "write 3 new files", "delete
 * old.html", "a change that does not fit", "find a problem".
 */

const MAX_FILES_LISTED = 200;
const FILE_NAME = /(?:[\w-]+\/)*[\w-]+\.\w{1,8}\b/g;

/** The prompt without the texts from the project, which would otherwise count as the user's words. */
export function withoutProjectText(prompt: string): string {
  const frames = [...prompt.matchAll(/^--- (\w{6}) end ---$/gm)].filter(([, word]) =>
    new RegExp(`^--- ${word} (?!end ---$).+ ---$`, 'm').test(prompt),
  );
  const last = frames.at(-1);
  return last ? prompt.slice(last.index + last[0].length).trimStart() : prompt;
}

/** What the owner wrote for this very turn. */
export function currentRequest(prompt: string): string {
  const own = withoutProjectText(prompt);
  return /<current_prompt\b[^>]*>([\s\S]*?)<\/current_prompt>/.exec(own)?.[1] ?? own;
}

/** How many files the message asks for, as in "change 30 files". */
const countIn = (request: string): number => Number(/\b(\d{1,3}) (?:new )?files\b/i.exec(request)?.[1] ?? 0);

const wantsChanges = (request: string): boolean => /\b(add|change|delete|fix|write)\b/i.test(request);

/** Every file that the agent can see: those of its folder, or those the app has told it about. */
function visibleFiles(req: AdapterTurnRequest): string[] {
  const dir = req.access?.projectDir;
  if (!dir) {
    const list = /^--- (\w{6}) .*files of the project ---\n([\s\S]*?)\n--- \1 end ---$/m.exec(req.prompt);
    return list?.[2]?.split('\n') ?? [];
  }
  try {
    return fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
      .sort()
      .slice(0, MAX_FILES_LISTED);
  } catch {
    return [];
  }
}

function readVisible(req: AdapterTurnRequest, file: string): string | null {
  const dir = req.access?.projectDir;
  if (!dir) {
    const sent = [...req.prompt.matchAll(/^--- (\w{6}) whole text of (\S+?)(?:, .*)? ---\n([\s\S]*?)^--- \1 end ---$/gm)];
    return sent.find((text) => text[2] === file)?.[3] ?? null;
  }
  try {
    return fs.readFileSync(path.join(dir, file), 'utf8');
  } catch {
    return null;
  }
}

function comment(file: string, text: string): string {
  if (/\.(html?|xml|svg|md)$/i.test(file)) return `<!-- ${text} -->`;
  if (/\.(css|scss)$/i.test(file)) return `/* ${text} */`;
  return /\.(py|rb|sh|ya?ml|toml)$/i.test(file) ? `# ${text}` : /\.txt$/i.test(file) ? text : `// ${text}`;
}

/** Adds a line after the last line that is in the file only once. */
function changeOf(mark: string, file: string, text: string, provider: ProviderId, fits: boolean): string {
  const name = PROVIDER_DISPLAY_NAMES[provider];
  const lines = text.split(/\r?\n/);
  const old = lines.findLast((line) => line.trim() && lines.filter((other) => other === line).length === 1) ?? '';
  return [
    `${mark} ABOUT ${file}: ${name} added a line that says who looked at this file.`,
    `${mark} CHANGE ${file}`,
    fits ? old : 'These lines are not in the file.',
    `${mark} TO`,
    ...(old ? [old] : []),
    comment(file, `${name} was here (${lines.length} lines before)`),
    `${mark} END`,
  ].join('\n');
}

function newFile(mark: string, file: string, provider: ProviderId): string {
  const name = PROVIDER_DISPLAY_NAMES[provider];
  return [
    `${mark} ABOUT ${file}: A new file from ${name}.`,
    `${mark} NEW ${file}`,
    comment(file, `Written by ${name}.`),
    `${mark} END`,
  ].join('\n');
}

/** The blocks that belong at the end of an answer, or an empty text when nothing is to be changed. */
export function buildChangeBlocks(provider: ProviderId, req: AdapterTurnRequest): string {
  const mark = /@@\w{6}/.exec(req.systemPrompt)?.[0];
  if (!mark || !req.access?.changes || !/You can suggest changes to the files/.test(req.systemPrompt)) return '';
  const request = currentRequest(req.prompt);
  if (!wantsChanges(request)) return '';

  const files = visibleFiles(req);
  const refused = /^--- (\w{6}) files that did not fit ---\n([\s\S]*?)\n--- \1 end ---$/m.exec(req.prompt)?.[2];
  const planned = /^Files to change: (.+)$/m.exec(withoutProjectText(req.prompt))?.[1]?.split(', ');
  const named = (text: string): string[] => [...new Set(text.match(FILE_NAME) ?? [])];
  const toDelete = named([...request.matchAll(/\bdelete ((?:[\w./-]+(?:,| and)? ?)+)/gi)].map((m) => m[1]).join(' '));
  const count = countIn(request);
  const wanted =
    refused !== undefined
      ? named(refused)
      : (planned ?? [...named(request), ...(count > 0 ? files.slice(0, count) : [])]);
  const targets = wanted.length > 0 ? wanted : files.slice(0, 1);
  const fits = refused !== undefined || !/\bdoes not fit\b/i.test(request);

  const blocks = [...new Set(targets)].map((file) => {
    if (toDelete.includes(file)) return `${mark} DELETE ${file}`;
    const text = readVisible(req, file);
    return text === null ? newFile(mark, file, provider) : changeOf(mark, file, text, provider, fits);
  });
  for (let i = targets.length; i < count && refused === undefined && !planned; i += 1) {
    blocks.push(newFile(mark, `notes/${provider}-${i + 1}.md`, provider));
  }
  return blocks.join('\n');
}

/** The second try at blocks that did not fit is nothing but blocks. */
export const isSecondTry = (req: AdapterTurnRequest): boolean =>
  /^--- \w{6} files that did not fit ---$/m.test(req.prompt);

/** Shares the files among the parts of a plan, at least one for each, when the planner was told about file changes. */
export function planFiles(req: AdapterTurnRequest, subtasks: TeamPlan['subtasks']): TeamPlan['subtasks'] {
  const request = currentRequest(req.prompt);
  if (!/"files":/.test(req.systemPrompt) || !wantsChanges(request)) return subtasks;
  const files = visibleFiles(req);
  const wanted = Array.from(
    { length: Math.max(countIn(request), subtasks.length) },
    (_, i) => files[i] ?? `notes/${subtasks[i]?.id ?? `file-${i + 1}`}.md`,
  );
  return subtasks.map((part, i) => ({ ...part, files: wanted.filter((_, n) => n % subtasks.length === i) }));
}

/** What a reviewer says about files that others changed: "find a problem" finds one, the next review solves it. */
export function reviewFiles(req: AdapterTurnRequest): Partial<Record<'files' | 'solvedFiles', unknown>> {
  if (!/"solvedFiles":/.test(req.systemPrompt)) return {};
  const known = /^--- (\w{6}) problems that were found .*---\n([\s\S]*?)\n--- \1 end ---$/m.exec(req.prompt)?.[2];
  if (known) return { solvedFiles: [...known.matchAll(/^- (.+?): /gm)].map((m) => m[1]) };
  const own = PROVIDER_DISPLAY_NAMES[req.provider];
  const others = [...req.prompt.matchAll(/^--- \w{6} differences in (\S+), \w+ by (.+) ---$/gm)].filter(
    ([, , by]) => !by!.split(', ').includes(own),
  );
  if (!others[0] || !/\bfind a problem\b/i.test(currentRequest(req.prompt))) return {};
  return { files: [{ path: others[0][1], problem: 'The new line does not say when it was added.' }] };
}
