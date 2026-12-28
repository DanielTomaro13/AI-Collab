#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { loadConfig } from '../src/server/config.js';
import {
  COUNCIL_LENSES,
  PROVIDER_IDS,
  QUALITY_TIERS,
  type CouncilLens,
  type ProviderId,
  type QualityTier,
  type RunMode,
} from '../src/shared/types.js';

interface ParsedArgs {
  command: string;
  positionals: string[];
  agents?: ProviderId[];
  quality: QualityTier;
  lens: CouncilLens;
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

Tips:
  - Pipe context via stdin: pbpaste | ai-collab council "critique this"
  - Press Ctrl+C while streaming to detach cleanly (run continues on your phone).
    Pass --cancel-on-exit to abort the run on Ctrl+C instead.
`;

function parseAgentsList(raw: string): ProviderId[] {
  const aliasMap: Record<string, ProviderId> = {
    agy: 'antigravity',
    antigravity: 'antigravity',
    claude: 'claude',
    grok: 'grok',
    codex: 'codex',
    chatgpt: 'codex',
  };
  const parts = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('At least one agent must be specified with -a/--agents.');
  }
  const resolved: ProviderId[] = [];
  for (const part of parts) {
    const mapped = aliasMap[part];
    if (!mapped || !PROVIDER_IDS.includes(mapped)) {
      throw new Error(`Unknown agent "${part}". Valid agents: ${PROVIDER_IDS.join(', ')} (or agy, chatgpt).`);
    }
    if (!resolved.includes(mapped)) {
      resolved.push(mapped);
    }
  }
  return resolved;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    command: '',
    positionals: [],
    quality: 'fast',
    lens: 'balanced',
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
  let activeMessageId: string | null = null;
  const messageLabels = new Map<string, string>();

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
        const kind = String(payload.roundKind ?? 'round');
        const idx = payload.roundIndex ?? '';
        process.stdout.write(`\n--- Round ${idx}: ${kind} ---\n`);
        activeMessageId = null;
      } else if (evType === 'message.started') {
        const msg = (payload.message ?? payload) as Record<string, unknown>;
        const msgId = String(msg.id ?? '');
        const agent = String(msg.agentId ?? 'agent');
        const kind = String(msg.kind ?? 'reply');
        const label = kind === 'synthesis' ? `${agent} (synthesis)` : agent;
        if (msgId) messageLabels.set(msgId, label);
      } else if (evType === 'message.delta') {
        const msgId = String(payload.messageId ?? '');
        const delta = typeof payload.delta === 'string' ? payload.delta : '';
        if (!delta) return false;
        if (msgId !== activeMessageId) {
          const label = messageLabels.get(msgId) ?? String(payload.agentId ?? 'agent');
          process.stdout.write(`\n[${label}]\n`);
          activeMessageId = msgId;
        }
        process.stdout.write(delta);
      } else if (evType === 'message.done') {
        const msg = (payload.message ?? payload) as Record<string, unknown>;
        if (msg.status === 'error') {
          const agent = String(msg.agentId ?? 'agent');
          process.stderr.write(`\n[${agent} error] ${String(msg.errorDetail ?? msg.errorCode ?? 'failed')}\n`);
        }
      } else if (evType === 'run.notice' || evType === 'run.degraded') {
        const text = String(payload.message ?? payload.reason ?? JSON.stringify(payload));
        process.stderr.write(`\n[notice] ${text}\n`);
      } else if (evType === 'team.plan.waiting') {
        process.stderr.write(`\n[waiting] Check the team's plan at: ${opts.deepLink}\n`);
      } else if (evType === 'run.paused') {
        process.stderr.write(`\n[paused] Run paused on error. Continue or retry at: ${opts.deepLink}\n`);
        return true;
      } else if (evType === 'run.completed' || evType === 'run.interrupted') {
        const status = String(payload.status ?? evType);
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
      await apiJson(
        opts.baseUrl,
        opts.token,
        `/api/runs/${encodeURIComponent(opts.runId)}/cancel`,
        { method: 'POST' },
      ).catch(() => {});
      process.stderr.write('Run canceled.\n');
    } else {
      process.stderr.write(`\nDetached cleanly (run continues on server): ${opts.deepLink}\n`);
    }
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || !args.command || args.command === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  const config = loadConfig();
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
    process.stdout.write(await res.text());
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

  const agents: ProviderId[] = args.agents ?? ['antigravity', 'claude', 'grok'];
  const councilConfig = mode === 'council' ? { lens: args.lens } : undefined;
  const relayConfig =
    mode === 'relay'
      ? agents.map((agentId, idx) => ({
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
          defaultQuality: args.quality,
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
        quality: args.quality,
        agents,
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

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`ai-collab error: ${msg}\n`);
  process.exit(1);
});
