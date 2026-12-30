import fs from 'node:fs';
import path from 'node:path';
import type { ActivityKind, ToolActivity, TurnAccess } from '../../shared/access.js';
import { ERROR_CODES } from '../../shared/errors.js';
import type { AdapterEvent } from '../../shared/types.js';
import { readablePathInside } from '../sandbox/secret-files.js';

/** File contents and search results pass through a CLI's event stream, often more than once. */
export const TOOL_TURN_MAX_STDOUT_BYTES = 24 * 1024 * 1024;

const MAX_DETAIL_CHARS = 300;
const MAX_URL_CHARS = 2000;
/** Search results to list when the answer itself names none of them. */
const UNNAMED_SOURCES = 5;
const REMARK_CHARS = 240;
const LINK_RE = /https?:\/\/[^\s<>"'\\)\]]+/g;

/** One finished tool call, as a CLI's event stream reported it. */
export interface ToolCall {
  kind: ActivityKind;
  /** The CLI's own name for the tool. */
  name: string;
  outcome: ToolActivity['outcome'];
  /** The file or folder it was given, as the model wrote it. */
  path?: string;
  /** Search words. */
  query?: string;
  /** Overrides the check below for tools that touch nothing, such as a to-do list. */
  harmless?: boolean;
}

export type ToolStep =
  | { type: 'started' }
  | { type: 'call'; call: ToolCall }
  | { type: 'source'; url: string; title?: string };

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function parseJsonRecord(line: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

/** Web addresses in plain text or Markdown. */
export function linksIn(text: string): string[] {
  return [...new Set((text.match(LINK_RE) ?? []).map((url) => url.replace(/[.,;:!?]+$/, '')))];
}

/** True when the text holds this address itself, with or without a last slash, not only a longer one that starts with it. */
export function namesLink(text: string, url: string): boolean {
  const address = url.replace(/\/$/, '');
  for (let at = text.indexOf(address); at >= 0; at = text.indexOf(address, at + 1)) {
    const rest = text.slice(at + address.length, at + address.length + 3).replace(/^\//, '');
    if (!/^(?:[\w/?#&=%~+-]|[.:,;]\w)/.test(rest)) return true;
  }
  return false;
}

/** Added to the system prompt, because the CLIs start in an empty folder and need full paths. */
export function withFolderNote(systemPrompt: string, access: TurnAccess | undefined): string {
  if (!access?.projectDir) return systemPrompt;
  const note =
    `The project folder is ${access.projectDir}. Give your file tools full paths that start with it, but in everything you write use paths inside the folder, such as src/main.js. ` +
    'Nothing else on this computer can be opened and nobody can approve it during your turn; for another folder the user has to choose it under Access. ' +
    'Files that hold passwords or keys, such as .env and .env.example, are closed and can be missing from lists and searches, so never say that such a file does not exist.';
  return systemPrompt.trim() ? `${systemPrompt}\n\n${note}` : note;
}

/**
 * Follows one turn's tool use. It turns finished calls into events, keeps remarks such as "Let me
 * look at the file" out of the answer, and notices when a CLI did something this turn does not allow.
 */
export class ToolLog {
  private held = '';
  private holding: boolean;
  private shown = false;
  private separate = false;
  private readonly sources = new Map<string, string | undefined>();

  constructor(
    private readonly agentName: string,
    private readonly access: TurnAccess | undefined,
    /**
     * `needsPaths`: a file tool whose event does not name a full path counts as outside the folder.
     * `connected`: the turn has tools of the owner's connections. The app itself notes what they do.
     */
    private readonly opts: { structured?: boolean; needsPaths?: boolean; connected?: boolean } = {},
  ) {
    this.holding = this.expectsTools;
  }

  private get expectsTools(): boolean {
    return Boolean(this.access) || this.opts.structured === true || this.opts.connected === true;
  }

  /** Text that arrived but is not part of the answer yet. */
  get pending(): string {
    return this.held;
  }

  /** Takes a piece of streamed text and returns what can be shown now. */
  text(chunk: string): string {
    if (!this.holding) return this.release(chunk);
    this.held += chunk;
    // A structured answer must be nothing but JSON, so there every remark waits for the end.
    if (this.opts.structured || this.held.length <= REMARK_CHARS) return '';
    return this.flush();
  }

  /** The events for one step. An error among them means the turn has to stop. */
  apply(step: ToolStep): AdapterEvent[] {
    switch (step.type) {
      case 'started': {
        const remark = this.toolStarted();
        return remark ? [{ type: 'thinking_delta', text: remark }] : [];
      }
      case 'source':
        this.addSource(step.url, step.title);
        return [];
      case 'call':
        return this.finished(step.call);
    }
  }

  private toolStarted(): string {
    const remark = this.held;
    this.held = '';
    this.holding = this.expectsTools;
    this.separate = this.shown;
    return remark;
  }

  /** Returns text that was held back, once no tool call can follow it. */
  flush(): string {
    const text = this.held;
    this.held = '';
    this.holding = false;
    return this.release(text);
  }

  private release(text: string): string {
    if (!text) return '';
    const gap = this.separate ? '\n\n' : '';
    this.separate = false;
    if (text.trim()) this.shown = true;
    return gap + text;
  }

  private finished(call: ToolCall): AdapterEvent[] {
    const detail = this.detail(call);
    const events: AdapterEvent[] = [
      {
        type: 'activity',
        activity: { kind: call.kind, outcome: call.outcome, ...(detail ? { detail } : {}) },
      },
    ];
    const problem = call.outcome === 'used' ? this.problem(call) : null;
    if (problem) {
      events.push({
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `${this.agentName} ${problem}, which this turn does not allow, so its answer was stopped. ${
          call.kind === 'web_search'
            ? 'Switch on web search for this conversation, or ask again.'
            : 'Update its CLI on your Mac, then run `npm run doctor -- --check-access`.'
        }`,
        retryable: false,
      });
    }
    return events;
  }

  private addSource(url: string, title?: string): void {
    if (!/^https?:\/\//i.test(url) || url.length > MAX_URL_CHARS) return;
    if (!this.sources.get(url)) this.sources.set(url, title?.trim().slice(0, MAX_DETAIL_CHARS) || undefined);
  }

  /** The pages the answer names, or the first results when it names none. */
  citations(answer: string): AdapterEvent[] {
    const found = [...this.sources];
    const named = found.filter(([url]) => namesLink(answer, url));
    return (named.length > 0 ? named : found.slice(0, UNNAMED_SOURCES)).map(([url, title]) => ({
      type: 'citation',
      citation: { url, ...(title ? { title } : {}) },
    }));
  }

  private detail(call: ToolCall): string | undefined {
    const raw =
      call.kind === 'other'
        ? call.name
        : call.kind === 'web_search'
          ? call.query
          : ((call.kind === 'search_files' ? this.shortPattern(call.query) : undefined) ??
            this.shortPath(call.path));
    return raw?.replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_CHARS) || undefined;
  }

  private shortPattern(pattern: string | undefined): string | undefined {
    const folder = this.access?.projectDir;
    const short = folder ? pattern?.replaceAll(`${folder}/`, '') : pattern;
    return short && !path.isAbsolute(short) ? short : undefined;
  }

  /** The path inside the project folder, or nothing: a full path never leaves this module. */
  private shortPath(target: string | undefined): string | undefined {
    const folder = this.access?.projectDir;
    if (!folder || !target || !path.isAbsolute(target)) return undefined;
    const inside = path.relative(folder, path.resolve(target));
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return undefined;
    return inside.split(path.sep).join('/') || '.';
  }

  private problem(call: ToolCall): string | null {
    if (call.harmless) return null;
    switch (call.kind) {
      case 'web_search':
        return this.access?.web ? null : 'searched the web';
      case 'read_file':
      case 'list_files':
      case 'search_files': {
        const folder = this.access?.projectDir;
        if (!folder) return 'opened files';
        if (call.path === undefined || !path.isAbsolute(call.path)) {
          return this.opts.needsPaths ? 'opened files without saying where' : null;
        }
        // Nothing was read from a path that does not exist, such as one the model guessed.
        const wasInside = fs.existsSync(call.path)
          ? readablePathInside(folder, call.path) !== null
          : this.shortPath(call.path) !== undefined;
        return wasInside ? null : 'opened a file outside the project';
      }
      // Changes are only suggested in an answer. No CLI has a tool for them.
      case 'change_file':
      case 'connection':
      case 'other':
        return `used a tool (${call.name.slice(0, 60)})`;
    }
  }
}
