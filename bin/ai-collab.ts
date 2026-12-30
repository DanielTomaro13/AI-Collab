#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/server/config.js';
import { chosenByItself, linkedHealth, mentionsOf, type ProvidersAnswer } from '../src/shared/linked.js';
import {
  COUNCIL_LENSES,
  PROVIDER_IDS,
  QUALITY_TIERS,
  type BuiltInId,
  type CouncilLens,
  type MessageRecord,
  type ProviderId,
  type QualityTier,
  type RunMode,
} from '../src/shared/types.js';
import { promptName, setLinkedNames } from '../src/shared/wording.js';

interface ParsedArgs {
  command: string;
  positionals: string[];
  /** As they were typed: one of the four, or what `@` calls a linked AI by. */
  agents?: string[];
  quality?: QualityTier;
  lens?: CouncilLens;
  threadId?: string;
  cancelOnExit: boolean;
  help: boolean;
}

const USAGE = `AI-Collab Mac Companion CLI

Usage:
  ai-collab ask     [-a claude,grok] [-q fast|deep] [--thread <id>] [--cancel-on-exit] "<prompt>"
  ai-collab council [-a antigravity,claude,grok] [-q fast|deep] [-l balanced|red-team|architect-pragmatist|fact-check] [--thread <id>] "<prompt>"
  ai-collab relay   [-a claude,grok,antigravity] [-q fast|deep] [--thread <id>] "<prompt>"
  ai-collab open    <threadId>
  ai-collab export  <threadId>

A conversation that is continued with --thread keeps its own agents and settings unless you name others.
An AI that you linked with "npm run ais" is called by what stands behind its @ in the app, for example: -a study

Tips:
  - Pipe context via stdin: pbpaste | ai-collab council "critique this"
  - Press Ctrl+C while streaming to detach cleanly (run continues on your phone).
    Pass --cancel-on-exit to abort the run on Ctrl+C instead.
`;

function parseAgentsList(raw: string): string[] {
  const names = raw
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  if (names.length === 0) {
    throw new Error('At least one agent must be specified with -a/--agents.');
  }
  return names;
}

const CALLED: Record<string, BuiltInId> = {
  agy: 'antigravity',
  antigravity: 'antigravity',
  claude: 'claude',
  grok: 'grok',
  codex: 'codex',
  chatgpt: 'codex',
};

/** The agents that were meant. `linked`: what the app says about those that the owner linked. */
function findAgents(names: readonly string[], linked: ProvidersAnswer['linked']): ProviderId[] {
  const others = mentionsOf(linked?.ais ?? []);
  const found = names.map((name) => {
    const id = (Object.hasOwn(CALLED, name) ? CALLED[name] : undefined) ?? others.find(({ short }) => short === name)?.id;
    if (id) return id;
    const valid = [...PROVIDER_IDS, ...(linked?.ais ?? []).map(({ short }) => short)].join(', ');
    throw new Error(`Unknown agent "${name}". Valid agents: ${valid} (or agy, chatgpt).`);
  });
  return [...new Set(found)];
}

const USUAL_AGENTS: readonly ProviderId[] = ['antigravity', 'claude', 'grok'];

/** Of a new conversation without `-a`. Linked AIs only when none of the four can answer, as in the app. */
function usualAgents({ providers, linked }: ProvidersAnswer): ProviderId[] {
  if (!linked) return [...USUAL_AGENTS];
  const chosen = chosenByItself([...providers, ...linked.ais.map((view) => linkedHealth(view))], 'auto').map(({ provider }) => provider);
  return chosen.length > 0 && !chosen.some((id) => PROVIDER_IDS.includes(id as BuiltInId)) ? chosen : [...USUAL_AGENTS];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    command: '',
    positionals: [],
    cancelOnExit: false,
    help: false,
  };

  let i = 0;
  if (argv.length > 0 && !argv[0]?.startsWith('-')) {
    result.command = argv[0] ?? '';
    i = 1;
  }

  while (i < argv.length) {
    const arg = argv[i] ?? '';
    if (arg === '-h' || arg === '--help') {
      result.help = true;
      i += 1;
    } else if (arg === '-a' || arg === '--agents') {
      const val = argv[i + 1];
      if (!val) throw new Error(`${arg} requires a comma-separated list of agents.`);
      result.agents = parseAgentsList(val);
      i += 2;
    } else if (arg === '-q' || arg === '--quality') {
      const val = (argv[i + 1] ?? '').toLowerCase() as QualityTier;
      if (!QUALITY_TIERS.includes(val)) {
        throw new Error(`Invalid quality "${val}". Valid values: ${QUALITY_TIERS.join(', ')}.`);
      }
      result.quality = val;
      i += 2;
    } else if (arg === '-l' || arg === '--lens') {
      const val = (argv[i + 1] ?? '').toLowerCase() as CouncilLens;
      if (!COUNCIL_LENSES.includes(val)) {
        throw new Error(`Invalid lens "${val}". Valid values: ${COUNCIL_LENSES.join(', ')}.`);
      }
      result.lens = val;
      i += 2;
    } else if (arg === '-t' || arg === '--thread') {
      const val = argv[i + 1];
      if (!val) throw new Error(`${arg} requires a thread ID.`);
      result.threadId = val;
      i += 2;
    } else if (arg === '--cancel-on-exit') {
      result.cancelOnExit = true;
      i += 1;
    } else if (arg === '--') {
      result.positionals.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      result.positionals.push(arg);
      i += 1;
    }
  }

  return result;
}

async function readPipedStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function readCliToken(tokenPath: string): string | null {
  try {
    if (!fs.existsSync(tokenPath)) return null;
    const raw = fs.readFileSync(tokenPath, 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

async function apiJson<T>(
  baseUrl: string,
  token: string | null,
  endpoint: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('X-AI-Collab-CLI-Token', token);
  }

  const res = await fetch(`${baseUrl}${endpoint}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
      detail = parsed.error?.message ?? parsed.message ?? text;
    } catch {
      // Keep raw text
    }
    throw new Error(`HTTP ${res.status} from ${endpoint}: ${detail || res.statusText}`);
  }
  return (await res.json()) as T;
}

/** The folder with this program's `.env` and data, wherever the command is run from. */
function findAppRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  return dir;
}

/**
 * Writes text of an agent or a conversation. A terminal acts on control characters instead of showing
 * them, so it gets none but line breaks and tabs. A file or another program gets the text as it is.
 */
function print(stream: NodeJS.WriteStream, text: string): void {
  stream.write(stream.isTTY ? text.replace(/(?![\n\t])\p{Cc}/gu, '') : text);
}

/** Shows one answer at a time: the first one as it is written, the others when it is their turn. */
class AnswerPrinter {
  private readonly answers = new Map<string, { label: string; text: string; done: boolean }>();
  private shownId: string | null = null;

  start(id: string, label: string): void {
    this.answers.set(id, { label, text: '', done: false });
  }

  add(id: string, text: string): void {
    const answer = this.answers.get(id);
    if (!answer) return;
    answer.text += text;
    this.shownId ??= id;
    this.flush();
  }

  end(id: string, note?: string): void {
    const answer = this.answers.get(id);
    if (!answer) return;
    if (note) answer.text += `${answer.text ? '\n' : ''}[${note}]`;
    answer.done = true;
    this.shownId ??= id;
    this.flush();
  }

  /** Prints what is left, so that nothing is lost when the run ends early. */
  finish(): void {
    for (const answer of this.answers.values()) answer.done = true;
    this.flush();
  }

  private flush(): void {
    for (;;) {
      this.shownId ??= [...this.answers].find(([, a]) => a.text)?.[0] ?? null;
      const answer = this.shownId ? this.answers.get(this.shownId) : undefined;
      if (!answer) return;
      if (answer.label && answer.text) {
        process.stdout.write(`\n[${answer.label}]\n`);
        answer.label = '';
      }
      print(process.stdout, answer.text);
      answer.text = '';
      if (!answer.done) return;
      if (!answer.label) process.stdout.write('\n');
      this.answers.delete(this.shownId!);
      this.shownId = null;
    }
  }
}

function openBrowserUrl(url: string): void {
  if (process.platform !== 'darwin') {
    process.stdout.write(`${url}\n`);
    return;
  }
  const child = spawn('/usr/bin/open', [url], {
    shell: false,
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
}

async function streamRunSse(opts: {
  baseUrl: string;
  token: string | null;
  threadId: string;
  runId: string;
  deepLink: string;
  cancelOnExit: boolean;
}): Promise<void> {
  const controller = new AbortController();
  let detached = false;
  const printer = new AnswerPrinter();

  const onSigInt = (): void => {
    detached = true;
    controller.abort();
  };
  process.once('SIGINT', onSigInt);

  const headers = new Headers({ Accept: 'text/event-stream' });
  if (opts.token) {
    headers.set('X-AI-Collab-CLI-Token', opts.token);
  }

  try {
    const res = await fetch(`${opts.baseUrl}/api/threads/${encodeURIComponent(opts.threadId)}/events`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to open SSE stream (HTTP ${res.status}).`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let eventName = 'message';
    let dataLines: string[] = [];

    const handleEvent = (type: string, rawData: string): boolean => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        return false;
      }

      const evType = typeof parsed.type === 'string' ? parsed.type : type;
      const evRunId = typeof parsed.runId === 'string' ? parsed.runId : undefined;
      if (evRunId && evRunId !== opts.runId) {
        return false;
      }
      const payload =
        typeof parsed.payload === 'object' && parsed.payload !== null
          ? (parsed.payload as Record<string, unknown>)
          : parsed;

      if (evType === 'round.started') {
        const round = (payload.round ?? {}) as { roundIndex?: number; roundKind?: string };
        printer.finish();
        process.stdout.write(`\n--- Round ${round.roundIndex ?? '?'}: ${round.roundKind ?? 'round'} ---\n`);
      } else if (evType === 'message.started') {
        const msg = (payload.message ?? {}) as { id?: string; agentId?: string; kind?: string };
        const agent = msg.agentId ? promptName(msg.agentId) : 'agent';
        printer.start(String(msg.id), msg.kind === 'synthesis' ? `${agent} (synthesis)` : agent);
      } else if (evType === 'message.delta') {
        printer.add(String(payload.messageId), typeof payload.delta === 'string' ? payload.delta : '');
      } else if (evType === 'message.done') {
        const msg = (payload.message ?? {}) as Partial<MessageRecord>;
        printer.end(
          String(msg.id),
          msg.status === 'error' ? `error: ${msg.errorDetail ?? msg.errorCode ?? 'failed'}` : undefined,
        );
      } else if (evType === 'run.notice' || evType === 'run.degraded') {
        const text = String(payload.message ?? payload.reason ?? JSON.stringify(payload));
        print(process.stderr, `\n[notice] ${text}\n`);
      } else if (evType === 'team.plan.waiting') {
        process.stderr.write(`\n[waiting] Check the team's plan at: ${opts.deepLink}\n`);
      } else if (evType === 'run.paused') {
        process.stderr.write(`\n[paused] Run paused on error. Continue or retry at: ${opts.deepLink}\n`);
        return true;
      } else if (evType === 'run.completed' || evType === 'run.interrupted') {
        const status = String(payload.status ?? evType);
        printer.finish();
        process.stdout.write(`\n\n[done: ${status}] ${opts.deepLink}\n`);
        return true;
      }
      return false;
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx = buffer.indexOf('\n');
      while (nlIdx !== -1) {
        const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);

        if (rawLine === '') {
          if (dataLines.length > 0) {
            const shouldStop = handleEvent(eventName, dataLines.join('\n'));
            eventName = 'message';
            dataLines = [];
            if (shouldStop) {
              controller.abort();
              return;
            }
          }
        } else if (rawLine.startsWith('event:')) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
        nlIdx = buffer.indexOf('\n');
      }
    }
  } catch (err) {
    if (!detached) {
      throw err;
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
  }

  if (detached) {
    if (opts.cancelOnExit) {
      process.stderr.write('\nCanceling run...\n');
      try {
        await apiJson(opts.baseUrl, opts.token, `/api/runs/${encodeURIComponent(opts.runId)}/stop`, {
          method: 'POST',
          body: '{}',
        });
        process.stderr.write('Run canceled.\n');
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`The run could not be canceled and may still be going (${reason}). Stop it at: ${opts.deepLink}`);
      }
    } else {
      process.stderr.write(`\nDetached cleanly (run continues on server): ${opts.deepLink}\n`);
    }
  }
}

// `ai-collab ask … | head` closes the pipe as soon as it has seen enough. That is not a fault.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || !args.command || args.command === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  const config = loadConfig(undefined, { baseDir: findAppRoot() });
  const localUrl = `http://127.0.0.1:${config.port}`;
  const publicBase = config.publicUrl ?? localUrl;
  const cliToken = readCliToken(config.paths.cliTokenPath);

  if (args.command === 'open') {
    const threadId = args.positionals[0];
    if (!threadId) throw new Error('Usage: ai-collab open <threadId>');
    const url = `${publicBase}/t/${encodeURIComponent(threadId)}`;
    openBrowserUrl(url);
    process.stderr.write(`Opened ${url}\n`);
    return;
  }

  if (!cliToken && !config.devNoAuth) {
    throw new Error(
      `CLI token not found at ${config.paths.cliTokenPath}. Start the AI-Collab server first.`,
    );
  }

  if (args.command === 'export') {
    const threadId = args.positionals[0];
    if (!threadId) throw new Error('Usage: ai-collab export <threadId>');
    const headers = new Headers({ Accept: 'text/markdown, text/plain' });
    if (cliToken) headers.set('X-AI-Collab-CLI-Token', cliToken);
    const res = await fetch(
      `${localUrl}/api/threads/${encodeURIComponent(threadId)}/export?format=md`,
      { headers },
    );
    if (!res.ok) {
      throw new Error(`Export failed (HTTP ${res.status}): ${await res.text()}`);
    }
    print(process.stdout, await res.text());
    return;
  }

  const modeMap: Record<string, RunMode> = {
    ask: 'parallel',
    council: 'council',
    relay: 'relay',
  };
  const mode = modeMap[args.command];
  if (!mode) {
    throw new Error(`Unknown command "${args.command}". Run "ai-collab --help" for usage.`);
  }

  const piped = await readPipedStdin();
  const promptArg = args.positionals.join(' ').trim();
  const combinedPrompt =
    piped && promptArg
      ? `${promptArg}\n\n<stdin_context>\n${piped}\n</stdin_context>`
      : promptArg || piped;

  if (!combinedPrompt) {
    throw new Error(`No prompt provided. Pass a prompt argument or pipe input via stdin.`);
  }

  // A conversation that goes on keeps its own settings, so only what was asked for is sent.
  const isNew = !args.threadId;
  // Only the app that runs knows which AIs are linked, and what they are called.
  const asksForLinked = !args.agents?.every((name) => Object.hasOwn(CALLED, name));
  const known = asksForLinked ? await apiJson<ProvidersAnswer>(localUrl, cliToken, '/api/providers/health') : null;
  if (known?.linked) setLinkedNames([...known.linked.ais, ...known.linked.gone]);
  const agents = args.agents ? findAgents(args.agents, known?.linked) : isNew ? usualAgents(known!) : undefined;
  const quality = args.quality ?? (isNew ? 'fast' : undefined);
  const lens = args.lens ?? (isNew ? 'balanced' : undefined);
  const councilConfig = mode === 'council' && lens ? { lens } : undefined;
  const relayConfig =
    mode === 'relay'
      ? agents?.map((agentId, idx) => ({
          agentId,
          role: idx === 0 ? 'Draft' : idx === 1 ? 'Critique' : 'Refine',
        }))
      : undefined;

  let threadId = args.threadId;
  if (!threadId) {
    const created = await apiJson<{ thread?: { id: string }; id?: string }>(
      localUrl,
      cliToken,
      '/api/threads',
      {
        method: 'POST',
        body: JSON.stringify({
          defaultAgents: agents,
          defaultMode: mode,
          defaultQuality: quality,
          // The terminal cannot show a team's plan for checking, so the run must not wait for it.
          planCheck: 'never',
          ...(councilConfig ? { councilConfig } : {}),
          ...(relayConfig ? { relayConfig } : {}),
        }),
      },
    );
    threadId = created.thread?.id ?? created.id;
    if (!threadId) throw new Error('Server did not return a thread ID.');
  }

  const deepLink = `${publicBase}/t/${encodeURIComponent(threadId)}`;
  process.stderr.write(`Thread: ${deepLink}\n`);

  const started = await apiJson<{ run?: { id: string }; runId?: string; id?: string }>(
    localUrl,
    cliToken,
    `/api/threads/${encodeURIComponent(threadId)}/runs`,
    {
      method: 'POST',
      body: JSON.stringify({
        prompt: combinedPrompt,
        mode,
        quality,
        selectedAgents: agents,
        ...(councilConfig ? { councilConfig } : {}),
        ...(relayConfig ? { relayConfig } : {}),
        idempotencyKey: crypto.randomUUID(),
      }),
    },
  );
  const runId = started.run?.id ?? started.runId ?? started.id;
  if (!runId) throw new Error('Server did not return a run ID.');

  await streamRunSse({
    baseUrl: localUrl,
    token: cliToken,
    threadId,
    runId,
    deepLink,
    cancelOnExit: args.cancelOnExit,
  });
}

/** Nobody listens at the address of the app. `fetch` itself only says that it failed. */
const isNobodyThere = (err: unknown): boolean =>
  err instanceof TypeError && (err.cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';

main().catch((err: unknown) => {
  const msg = isNobodyThere(err)
    ? 'AI-Collab does not answer on this Mac. In its folder, npm run doctor says whether it is running.'
    : err instanceof Error ? err.message : String(err);
  print(process.stderr, `ai-collab error: ${msg}\n`);
  process.exit(1);
});
