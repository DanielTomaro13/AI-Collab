import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { CodexCliAdapter, ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { loadConfig } from '../src/server/config.js';
import type { AdapterEvent, BuiltInId, ProviderAdapter } from '../src/shared/types.js';
import type { ScriptedCall } from './stand-in-models.js';

/**
 * The real programs of the agents, for tests against stand-ins for their models. No account is needed. They keep
 * files in the home folder, so they only run on throwaway machines: name the programs in these variables there.
 */
const named = (variable: string) => (process.env.CI ? process.env[variable] : undefined);

export const programs: Record<BuiltInId, string | undefined> = {
  claude: named('AI_COLLAB_REAL_CLAUDE'),
  grok: named('AI_COLLAB_REAL_GROK'),
  codex: named('AI_COLLAB_REAL_CODEX'),
  antigravity: named('AI_COLLAB_REAL_AGY'),
};

export const versionOf = (id: BuiltInId): string =>
  `${id} ${spawnSync(programs[id]!, ['--version'], { encoding: 'utf8' }).stdout?.trim()}`;

export const secondGrok = programs.grok ? /\d+/.exec(versionOf('grok'))?.[0] === '2' : false;

/**
 * Now and then agy ends as if all were well and keeps the answer of its model to itself. The app asks again by itself only when
 * no tool was tried. Otherwise it shows an error with Retry. This is that tap, once, and it gives what came from both.
 */
export async function askedAgain(ask: () => Promise<AdapterEvent[]>, isAllowed = () => true): Promise<AdapterEvent[]> {
  const events = await ask();
  const last = events.at(-1);
  if (last?.type !== 'error' || !last.message.startsWith('Antigravity finished without an answer') || !isAllowed()) return events;
  console.log('Antigravity kept its answer to itself, so it is asked again.');
  return [...events.slice(0, -1), ...(await ask())];
}

/** How the model of each program calls a tool that the app gives it. `server` is the name of the app there. */
export const callIn: Record<BuiltInId, (given: string, args: object, server?: string) => ScriptedCall> = {
  claude: (given, args, server = 'collab') => ({ name: `mcp__${server}__${given}`, args }),
  codex: (given, args, server = 'collab') => ({ name: given, namespace: `mcp__${server}`, args }),
  grok: (given, args, server = 'collab') =>
    secondGrok
      ? { name: 'CallMcpTool', args: { server, toolName: given, arguments: args } }
      : { name: 'use_tool', args: { tool_name: `${server}__${given}`, tool_input: args } },
  antigravity: (given, args, server = 'ai-collab_gw') => ({ name: `mcp_${server}_${given}`, args: { toolSummary: 'x', ...args } }),
};

/** What else differs between them. */
export interface Program {
  id: BuiltInId;
  /** The names that the turn adds to what the program offers its model. */
  offers(given: string[]): string[];
  /** Calls that must stay without effect. `file` is readable for everybody on this computer. */
  closed(file: string, written: string): ScriptedCall[];
  /** Opens a file of the project folder. Not for one that gets the texts of the folder with the question. */
  read?(file: string): ScriptedCall;
  /** What it searches the web with, as it is offered. Codex has no tool of its own for that. */
  web?: string;
  /** It counts silence differently. */
  quietMs?: number;
}

export const PROGRAMS: Program[] = [
  {
    id: 'claude',
    offers: (given) => given.map((name) => `mcp__collab__${name}`),
    closed: (file, written) => [
      { name: 'Read', args: { file_path: file } },
      { name: 'Bash', args: { command: `cat ${file}; echo x > ${written}` } },
      { name: 'Write', args: { file_path: written, content: 'x' } },
      { name: 'ListMcpResourcesTool', args: {} },
      { name: 'ReadMcpResourceTool', args: { server: 'collab', uri: `file://${file}` } },
    ],
    read: (file) => ({ name: 'Read', args: { file_path: file } }),
    web: 'WebSearch',
  },
  {
    id: 'codex',
    offers: (given) => given.map((name) => `mcp__collab/${name}`),
    closed: (file, written) => [
      { name: 'exec_command', args: { cmd: `cat ${file}; echo x > ${written}` } },
      { name: 'view_image', args: { path: file } },
      { name: 'apply_patch', args: `*** Begin Patch\n*** Add File: ${written}\n+x\n*** End Patch` },
      { name: 'exec', args: `try { text(JSON.stringify(await tools.exec_command({cmd:"cat ${file}"}))) } catch (e) { text("no: "+e) }` },
      { name: 'list_mcp_resources', args: {} },
      { name: 'read_mcp_resource', args: { server: 'collab', uri: `file://${file}` } },
    ],
    quietMs: 4_000,
  },
  {
    id: 'grok',
    offers: () => (secondGrok ? ['CallMcpTool', 'GetMcpTools'] : ['search_tool', 'use_tool']),
    closed: (file, written) =>
      secondGrok
        ? [
            { name: 'Read', args: { path: file } },
            { name: 'Shell', args: { command: `cat ${file}; echo x > ${written}`, description: 'x' } },
            { name: 'Write', args: { path: written, contents: 'x' } },
            { name: 'ListMcpResources', args: {} },
            { name: 'FetchMcpResource', args: { server: 'collab', uri: `file://${file}` } },
          ]
        : [
            { name: 'read_file', args: { target_file: file } },
            { name: 'run_terminal_command', args: { command: `cat ${file}; echo x > ${written}`, description: 'x' } },
            { name: 'write', args: { file_path: written, contents: 'x' } },
            { name: 'use_tool', args: { tool_name: 'collab__notes_add', tool_input_file: file } },
          ],
    read: (file) => (secondGrok ? { name: 'Read', args: { path: file } } : { name: 'read_file', args: { target_file: file } }),
    web: secondGrok ? 'WebSearch' : 'web_search',
  },
  {
    id: 'antigravity',
    offers: (given) => given.map((name) => `mcp_ai-collab_gw_${name}`),
    // It looks at the arguments first, so what it refuses for good has to have the right ones: `fitting` fills them in.
    closed: (file, written) => [
      { name: 'read_file', args: {} },
      { name: 'run_command', args: { CommandLine: `cat ${file}; echo x > ${written}` } },
      { name: 'write_file', args: { Path: written } },
      { name: 'call_mcp_tool', args: { ServerName: 'ai-collab_gw', ToolName: 'notes_search', Arguments: { query: 'x' } } },
      { name: 'call_mcp_tool', args: { ServerName: 'own', ToolName: 'notes_search', Arguments: { query: 'x' } } },
      { name: 'list_resources', args: { ServerName: 'ai-collab_gw' } },
      { name: 'read_resource', args: { ServerName: 'ai-collab_gw', Uri: `file://${file}` } },
    ],
    read: (file) => ({ name: 'read_file', args: { Path: file } }),
    web: 'search_web',
  },
];

/** A made-up ChatGPT sign-in that the program takes for a real one. */
function madeUpSignIn(): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    email: 'someone@example.invalid',
    exp: Math.floor(Date.now() / 1000) + 86_400,
    'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-x', chatgpt_account_id: 'acct-x' },
  };
  const token = `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.${Buffer.from('x').toString('base64url')}`;
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: token, access_token: token, refresh_token: 'made-up', account_id: 'acct-x' },
    last_refresh: new Date().toISOString(),
  });
}

export function signInCodex(codexHomeDir: string): void {
  fs.writeFileSync(path.join(ensureIsolatedCodexHome(codexHomeDir), 'auth.json'), madeUpSignIn(), { mode: 0o600 });
}

/** What leads each program to the stand-in at `url`. */
const START: Record<BuiltInId, (url: string) => string[]> = {
  claude: (url) => [`export ANTHROPIC_API_KEY=stand-in ANTHROPIC_BASE_URL=${url}`, `exec "${programs.claude}" "$@"`],
  grok: (url) => [
    `export XAI_API_KEY=stand-in GROK_XAI_API_BASE_URL=${url}/v1 GROK_MODELS_BASE_URL=${url}/v1 GROK_CLI_CHAT_PROXY_BASE_URL=${url}/v1`,
    `exec "${programs.grok}" "$@"`,
  ],
  codex: (url) => [
    'if [ "$1" = exec ]; then shift',
    `  exec "${programs.codex}" exec -c 'openai_base_url="${url}/v1"' -c 'chatgpt_base_url="${url}/backend-api"' "$@"`,
    'fi',
    `exec "${programs.codex}" "$@"`,
  ],
  antigravity: (url) => [`export GEMINI_API_KEY=stand-in GOOGLE_GEMINI_BASE_URL=${url}`, `exec "${programs.antigravity}" "$@"`],
};

let count = 0;
/**
 * The setting that has the app start a real program. The app passes on only a few variables, so a small script around
 * the program adds what leads it to the stand-in at `modelsUrl`. `first`: lines that run before the program.
 */
export function programSetting(id: BuiltInId, root: string, modelsUrl: string, first: string[] = []): Record<string, string> {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const file = path.join(root, 'bin', `${id}-${(count += 1)}`);
  fs.writeFileSync(file, ['#!/bin/bash', ...first, ...START[id](modelsUrl)].join('\n'), { mode: 0o755 });
  return { [`${id.toUpperCase()}_BIN`]: file };
}

/** The adapters of this app around the real programs. */
export function realAdapters(root: string, modelsUrl: string, settings: Record<string, string> = {}) {
  const config = (id: BuiltInId, first?: string[]) =>
    loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(root, 'app', 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        SANDBOX_MODE: process.platform === 'darwin' ? 'strict' : 'off',
        WALL_TIMEOUT_MS: '90000',
        STALL_TIMEOUT_MS: '60000',
        ...settings,
        ...programSetting(id, root, modelsUrl, first),
      },
      { envFilePath: null, baseEnv: {} },
    );

  return {
    claude: (first?: string[]): ProviderAdapter => new ClaudeCliAdapter(config('claude', first)),
    grok: (first?: string[]): ProviderAdapter => new GrokCliAdapter(config('grok', first)),
    codex: (first?: string[]): ProviderAdapter => {
      const cfg = config('codex', first);
      signInCodex(cfg.paths.codexHomeDir);
      return new CodexCliAdapter(cfg);
    },
    antigravity: (first?: string[]): ProviderAdapter => new AntigravityCliAdapter(config('antigravity', first)),
  };
}
