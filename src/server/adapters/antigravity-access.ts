import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ActivityKind, TurnAccess } from '../../shared/access.js';
import type { ForgetAgyFolder } from '../changes/types.js';
import { SECRET_FILE_NAMES, SECRET_FOLDER_NAMES } from '../sandbox/secret-files.js';
import { AGY_GATEWAY, AGY_TOOL_PREFIX, removeAgyWorkspace } from './antigravity-guard.js';
import { withoutPaths } from './reply-checks.js';
import { asRecord, asText, linksIn, parseJsonRecord, type ToolCall, type ToolStep } from './tool-use.js';
import { isSince } from './versions.js';

/**
 * How Antigravity is limited: rules in a settings file, a check before every tool call
 * (`antigravity-guard.ts`), and a look at what its events report. No `agy` program was available
 * while this was written; flags and formats come from its changelog and public documentation.
 * Everything here is therefore built to stop with a message when `agy` does something else.
 */

/** The first version whose changelog names `--settings`. Older ones start in Default mode anyway. */
const SETTINGS_SINCE = [1, 5, 8] as const;
const UPDATE_FIX = 'Run `agy update` on your Mac, then `npm run doctor -- --check-access`.';

/** The first version whose changelog names `agy login --status`. */
const LOGIN_STATUS_SINCE = [1, 5, 28] as const;

/** Null when the version is unknown, which is treated like a current one. */
export const agyTakesSettings = (versionLine: string | undefined): boolean | null => isSince(versionLine, SETTINGS_SINCE);

/** An older version could take the question for a wish to sign in, and open a browser. */
export const agyTellsLogin = (versionLine: string | undefined): boolean => isSince(versionLine, LOGIN_STATUS_SINCE) === true;

export const AGY_TOO_OLD_MESSAGE = `This version of Antigravity cannot be limited to one folder or to web search. ${UPDATE_FIX}`;

/** The choice under which agy refuses whatever no rule allows, because nobody is there to answer. */
const AGY_ASKS = 'request-review';

/** In a rule these characters could stand for other folders too. */
const UNSAFE_IN_RULES = /[*?[\]{}()\\,\p{Cc}]/u;

export const AGY_FOLDER_NAME_MESSAGE =
  'Antigravity cannot be limited to this project folder, because its path contains brackets, a comma, * or ?. Rename the folder, or leave files off for Antigravity.';

/** `connected`: the turn has tools, which agy finds in the folder it starts in. */
export function agyAccessSettings(
  access: TurnAccess | undefined,
  sandboxDir: string,
  connected = false,
): Record<string, unknown> {
  const folder = access?.projectDir ?? null;
  if (folder && UNSAFE_IN_RULES.test(folder)) throw new Error(AGY_FOLDER_NAME_MESSAGE);
  // A rule for a folder covers everything in it. Apart from a lone `*` there are no wildcards, and agy
  // skips rules it does not know, such as one for web search. The check before each call covers those.
  return {
    // The mode that asks before it acts. Without this, agy starts in Auto mode since 1.5.7 and
    // decides for itself what it runs and reads.
    agentMode: '',
    // What no rule allows is refused, also when the owner chose something else for their own use of agy.
    ...(connected ? { toolPermission: AGY_ASKS } : {}),
    permissions: {
      allow: [
        ...(folder ? [`read_file(${folder})`] : []),
        ...(connected ? [`mcp(${AGY_GATEWAY}/*)`] : []),
      ],
      ask: [],
      deny: [
        'command(*)',
        'unsandboxed(*)',
        'write_file(*)',
        ...(connected ? [] : ['mcp(*)']),
        'read_url(*)',
        'execute_url(*)',
        'download_url(*)',
        ...(folder
          ? [
              // The working folder is open by default, and other turns keep their prompt files there.
              `read_file(${sandboxDir})`,
              ...[...SECRET_FILE_NAMES, ...SECRET_FOLDER_NAMES]
                .filter((name) => !name.includes('*'))
                .map((name) => `read_file(${folder}/${name})`),
            ]
          : ['read_file(*)']),
      ],
    },
  };
}

function settingsFileFor(
  agyHomeDir: string,
  access: TurnAccess | undefined,
  sandboxDir: string,
  connected: boolean,
): { filePath: string; content: string } {
  const content = `${JSON.stringify(agyAccessSettings(access, sandboxDir, connected), null, 2)}\n`;
  // One file per set of limits, so turns that run side by side never change each other's.
  const id = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
  return { filePath: path.join(agyHomeDir, `ai-collab-limits-${id}.json`), content };
}

/** Writes the settings file for this kind of turn when it is missing or differs, and returns its path. */
export function writeAgyAccessSettings(
  agyHomeDir: string,
  access: TurnAccess | undefined,
  sandboxDir: string,
  connected = false,
): string {
  const { filePath, content } = settingsFileFor(agyHomeDir, access, sandboxDir, connected);
  try {
    if (fs.lstatSync(filePath).isFile() && fs.readFileSync(filePath, 'utf8') === content) {
      fs.chmodSync(filePath, 0o600);
      return filePath;
    }
  } catch {
    // Missing or unreadable: written below.
  }
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.rmSync(tmpPath, { force: true });
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

/** Every copy of a project folder has a path of its own, so what was written for it is of no use later. */
export const forgetAgyFolder: ForgetAgyFolder = ({ homeDir, sandboxDir, projectDir }) => {
  // The adapter names these files after the real paths of the two folders.
  if (!fs.existsSync(homeDir) || !fs.existsSync(sandboxDir)) return;
  const [home, sandbox] = [fs.realpathSync.native(homeDir), fs.realpathSync.native(sandboxDir)];
  for (const web of [false, true]) {
    const access: TurnAccess = { web, projectDir, changes: false };
    removeAgyWorkspace(home, sandbox, access);
    // For a folder with such a name no settings file is ever written.
    if (UNSAFE_IN_RULES.test(projectDir)) continue;
    for (const connected of [false, true]) {
      fs.rmSync(settingsFileFor(home, access, sandbox, connected).filePath, { force: true });
    }
  }
};

const BAD_FLAG_RE =
  /(unknown|unrecogni[sz]ed|undefined|invalid|unsupported|not defined|needs an argument)[^\n]*--?(settings|mode)\b/i;
const COMPLAINT_RE = /malformed|invalid|fail|could ?n[o']t|cannot|can't|unable|ignor|unknown|unsupported|not found|error/i;

/** The message to show when agy said on stderr that it did not take the limits, or null. */
export function agyLimitsRejected(stderr: string): string | null {
  const line = stderr
    .split('\n')
    .find((l) => BAD_FLAG_RE.test(l) || (l.includes('ai-collab-limits-') && COMPLAINT_RE.test(l)));
  return line === undefined
    ? null
    : `Antigravity did not accept the limits AI-Collab sets for it, so its answer was stopped. ${UPDATE_FIX} It said: ${withoutPaths(line.trim()).slice(0, 300)}`;
}

/** The message to show when agy's first event says that it works without asking, or null. */
export function agyModeProblem(line: string, access: TurnAccess | undefined, connected = false): string | null {
  const obj = parseJsonRecord(line);
  if (!obj || String(obj.event ?? obj.type).toLowerCase() !== 'init') return null;
  const init = asRecord(obj.init) ?? obj;
  const modes = [init.permission_mode, init.agent_mode, init.mode].map((m) => String(m ?? '').toLowerCase());
  if (modes.includes('auto')) {
    return `Antigravity started in Auto mode, which ignores AI-Collab's choice, so its answer was stopped. ${UPDATE_FIX}`;
  }
  if (connected && modes[0] !== AGY_ASKS) {
    return `Antigravity did not take over the limits AI-Collab sets for a turn with connected services, so its answer was stopped. ${UPDATE_FIX}`;
  }
  // The deny rules still hold in this mode, but nothing would stop it from reading other folders.
  if (access?.projectDir && modes.includes('always-proceed')) {
    return 'Antigravity is set to act without asking, so AI-Collab cannot keep it inside one folder. In `agy`, open `/config`, set Tool Permission to request-review, then ask again.';
  }
  return null;
}

// Matched against the tool names in the changelog: search_web, read_url_content, read_file,
// write_file, edit_file, call_mcp_tool, define_subagent, run_workflow.
const KIND_PATTERNS: ReadonlyArray<[RegExp, ActivityKind]> = [
  [/search_web|web_search/i, 'web_search'],
  [/url|browser|fetch/i, 'other'],
  [/read_file|view_file|read_many/i, 'read_file'],
  [/grep|find|glob|search/i, 'search_files'],
  [/list/i, 'list_files'],
];
const ACTS_RE =
  /url|browser|fetch|command|terminal|shell|exec|write|edit|replace|create|delete|mcp|subagent|workflow|schedule|generate_image/i;
const TEXT_STEP_RE =
  /^(user_input|(agent|model|assistant)?_?(response|message|thought|thinking|reasoning)|assistant)$/i;

const RUNNING_RE = /^(active|running|pending|started|in_progress|waiting|queued)?$/i;
const FAILED_RE = /fail|error|cancel|timeout/i;
const REFUSED_RE = /denied|refused|rejected|not permitted|not allowed|permission/i;
/** Longer output is a file or a search result, even when it contains one of those words. */
const MAX_REFUSAL_CHARS = 600;

const callOf = (step: Record<string, unknown>): Record<string, unknown> =>
  asRecord(step.tool_info) ?? asRecord(step.tool_call) ?? asRecord(step.tool_use) ?? asRecord(step.tool) ?? step;

function toolName(step: Record<string, unknown>): string | null {
  const stepType = asText(step.step_type) ?? '';
  if (TEXT_STEP_RE.test(stepType)) return null;
  const call = callOf(step);
  const named = asText(call.tool_name) ?? asText(call.toolName) ?? asText(call.name) ?? asText(step.tool_name) ?? asText(step.tool);
  if (named) return named;
  const known = [/tool/i, ACTS_RE, ...KIND_PATTERNS.map(([re]) => re)];
  return known.some((re) => re.test(stepType)) ? stepType : null;
}

/** True for a step that reports a tool, whose text is a file or a search result and not the answer. */
export function isAgyToolStep(step: Record<string, unknown>): boolean {
  return toolName(step) !== null;
}

function kindOf(name: string): ActivityKind {
  return KIND_PATTERNS.find(([re]) => re.test(name))?.[1] ?? 'other';
}

function describeInput(step: Record<string, unknown>): Pick<ToolCall, 'path' | 'query'> {
  const call = callOf(step);
  const input =
    [call.input, call.args, call.arguments, call.parameters, call.tool_input, call.tool_args]
      .map((raw) => (typeof raw === 'string' ? parseJsonRecord(raw) : asRecord(raw)))
      .find((r) => r !== null) ?? call;
  const pick = (re: RegExp): string | undefined => {
    const entry = Object.entries(input).find(([key, value]) => re.test(key) && asText(value));
    return entry ? asText(entry[1]) : undefined;
  };
  return {
    path: pick(/path|directory|folder|^file$|target_?file/i)?.replace(/^file:\/\//, ''),
    query: pick(/query|pattern/i),
  };
}

function outputText(step: Record<string, unknown>): string {
  const info = asRecord(step.tool_info);
  return [info?.output, info?.error, step.output, step.result, step.tool_output, step.tool_result, step.content, step.text, step.error]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
    .join('\n');
}

/** Reads tool steps and the list of refused actions from agy's event stream. */
export class AgyToolReader {
  /** Finished steps without any output. The last event tells whether those were refused. */
  private unproven: Array<Omit<ToolCall, 'outcome'>> = [];
  private sawRefusal = false;
  /** Whether any tool was tried, also one of the gateway. */
  sawTool = false;

  constructor(private readonly connected = false) {}

  read(line: string): ToolStep[] {
    const obj = parseJsonRecord(line);
    if (!obj) return [];
    const kind = String(obj.event ?? obj.type).toLowerCase();
    if (kind === 'result') return this.end(asRecord(obj.result) ?? obj);
    if (kind !== 'step_update') return [];
    const step = asRecord(obj.step_update) ?? asRecord(obj.step) ?? obj;
    const name = toolName(step);
    if (!name) return [];
    this.sawTool = true;
    const state = asText(step.state) ?? asText(step.status) ?? '';
    const output = outputText(step);
    if (RUNNING_RE.test(state)) return [{ type: 'started' }];
    // The gateway itself notes what its tools do.
    if (this.connected && name.startsWith(AGY_TOOL_PREFIX)) return [];

    const kindOfTool = kindOf(name);
    const call = {
      name,
      kind: kindOfTool,
      ...describeInput(step),
      harmless: kindOfTool === 'other' && !ACTS_RE.test(name),
    };
    if (REFUSED_RE.test(state) || (output.length < MAX_REFUSAL_CHARS && REFUSED_RE.test(output))) {
      this.sawRefusal = true;
      return [{ type: 'call', call: { ...call, outcome: 'refused' } }];
    }
    if (FAILED_RE.test(state) || step.error || asRecord(step.tool_info)?.error) return [{ type: 'call', call: { ...call, outcome: 'failed' } }];
    if (!output) {
      this.unproven.push(call);
      return [];
    }
    return [
      { type: 'call', call: { ...call, outcome: 'used' } },
      ...(call.kind === 'web_search'
        ? linksIn(output).map((url): ToolStep => ({ type: 'source', url }))
        : []),
    ];
  }

  private end(result: Record<string, unknown>): ToolStep[] {
    const denied = Array.isArray(result.denied_actions) ? result.denied_actions : [];
    if (denied.length > 0) this.sawTool = true;
    const outcome = denied.length > 0 ? 'refused' : 'used';
    const steps = this.unproven.map((call): ToolStep => ({ type: 'call', call: { ...call, outcome } }));
    if (steps.length === 0 && !this.sawRefusal) {
      steps.push(...denied.map((raw): ToolStep => ({ type: 'call', call: refusedAction(raw) })));
    }
    this.unproven = [];
    return steps;
  }
}

/** An entry of `denied_actions`: `action(target)`, or an object that holds both. */
function refusedAction(raw: unknown): ToolCall {
  const entry = asRecord(raw);
  const text = asText(raw) ?? '';
  const rule = /^([\w-]+)\((.*)\)$/s.exec(text.trim());
  const name =
    rule?.[1] ?? asText(entry?.action) ?? asText(entry?.tool) ?? asText(entry?.name) ?? (text.slice(0, 60) || 'unknown');
  const target = rule?.[2] ?? asText(entry?.target) ?? asText(entry?.resource);
  const kind = kindOf(name);
  return {
    name,
    kind,
    outcome: 'refused',
    ...(target ? (kind === 'web_search' ? { query: target } : { path: target }) : {}),
  };
}
