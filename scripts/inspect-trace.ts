import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { redactSecrets } from '../src/server/hooks/secret-guard.js';
import { redactString } from '../src/server/logger.js';
import { TraceStore, type TraceSpan } from '../src/server/observability/trace.js';
import type { MessageRecord, ProviderId, RunRecord, RunRoundRecord } from '../src/shared/types.js';

const USAGE = `AI-Collab Trace Inspector & Replay Exporter

Usage:
  npm run trace:inspect -- <runId>
  npm run trace:export  -- <runId> [--redact] [--out <file.json>]

Subcommands:
  inspect <runId>                      Print timeline of spans, TTFT, latency, tokens, retries, and errors
  export  <runId> [--redact] [--out]   Export sanitized JSON replay bundle for MockProviderAdapter tests
`;

const TS_NET_RE = new RegExp('[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.ts\\.net', 'gi');
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeText(input: string, deepRedact: boolean): string {
  let out = redactString(redactSecrets(input).redactedText);
  if (!deepRedact) return out;

  const homeDir = os.homedir();
  let realHomeDir = homeDir;
  try {
    realHomeDir = fs.realpathSync(homeDir);
  } catch {
    // Keep os.homedir()
  }

  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USER ?? '';
  }
  const host = os.hostname();
  const shortHost = host.split('.')[0] ?? '';

  out = out.replace(TS_NET_RE, 'example.ts.net');
  out = out.replace(EMAIL_RE, '<redacted-email>');
  if (realHomeDir && realHomeDir !== '/') {
    out = out.replace(new RegExp(escapeRegExp(realHomeDir), 'g'), '<HOME>');
  }
  if (homeDir && homeDir !== realHomeDir && homeDir !== '/') {
    out = out.replace(new RegExp(escapeRegExp(homeDir), 'g'), '<HOME>');
  }
  if (host && host.length >= 3 && host.toLowerCase() !== 'localhost') {
    out = out.replace(new RegExp(escapeRegExp(host), 'gi'), '<HOST>');
  }
  if (shortHost && shortHost.length >= 3 && shortHost !== host && shortHost.toLowerCase() !== 'localhost') {
    out = out.replace(new RegExp(`\\b${escapeRegExp(shortHost)}\\b`, 'gi'), '<HOST>');
  }
  if (username && username.length >= 3) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(username)}\\b`, 'g'), '<USER>');
  }
  return out;
}

function sanitizeValue<T>(value: T, deepRedact: boolean): T {
  if (typeof value === 'string') {
    return sanitizeText(value, deepRedact) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, deepRedact)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeValue(v, deepRedact);
    }
    return out as T;
  }
  return value;
}

function numAttr(span: TraceSpan, keys: string[]): number | undefined {
  for (const key of keys) {
    const val = span.attributes[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function strAttr(span: TraceSpan, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = span.attributes[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function readDbRunDetails(
  dbPath: string,
  runId: string,
): { run?: RunRecord; rounds: RunRoundRecord[]; messages: MessageRecord[] } {
  if (!fs.existsSync(dbPath)) {
    return { rounds: [], messages: [] };
  }
  const db = new DbClient(dbPath, { autoMigrate: false });
  try {
    const repo = new Repository(db);
    const run = repo.getRun(runId);
    if (!run) return { rounds: [], messages: [] };
    const rounds = repo.listRounds(runId);
    const messages = repo.listMessagesByRun(runId);
    return { run, rounds, messages };
  } finally {
    db.close();
  }
}

function cmdInspect(runId: string): void {
  const config = loadConfig();
  const traceStore = new TraceStore({ dataDir: config.paths.dataDir });
  const spans = traceStore.readTrace(runId);
  const dbDetails = readDbRunDetails(config.paths.dbPath, runId);

  if (spans.length === 0 && !dbDetails.run) {
    throw new Error(
      `No trace file (${traceStore.getTracePath(runId)}) or SQLite run record found for "${runId}".`,
    );
  }

  const sortedSpans = [...spans].sort((a, b) => a.startTimeMs - b.startTimeMs);
  const originMs =
    sortedSpans[0]?.startTimeMs ?? dbDetails.run?.startedAt ?? Date.now();
  const maxEndMs = sortedSpans.reduce(
    (acc, s) => Math.max(acc, s.endTimeMs),
    dbDetails.run?.finishedAt ?? originMs,
  );
  const totalLatencyMs = Math.max(0, maxEndMs - originMs);

  const traceId = sortedSpans[0]?.traceId ?? 'n/a';
  const mode = dbDetails.run?.mode ?? strAttr(sortedSpans[0] ?? ({ attributes: {} } as TraceSpan), ['mode']) ?? 'unknown';
  const status = dbDetails.run?.status ?? 'unknown';
  const bundleVersion = dbDetails.run?.promptBundleVersion ?? 'unknown';

  process.stdout.write(`AI-Collab Trace Summary: ${runId}\n`);
  process.stdout.write('='.repeat(84) + '\n');
  process.stdout.write(
    `Trace ID: ${traceId} | Mode: ${mode} | Status: ${status} | Prompt Bundle: ${bundleVersion}\n`,
  );
  process.stdout.write(`Total Latency: ${totalLatencyMs}ms | Spans: ${sortedSpans.length}\n\n`);

  if (sortedSpans.length > 0) {
    process.stdout.write(
      `${'Offset'.padStart(8)}  ${'Span'.padEnd(22)}  ${'Dur'.padStart(8)}  ${'St'.padEnd(5)}  Details\n`,
    );
    process.stdout.write('-'.repeat(84) + '\n');

    for (const span of sortedSpans) {
      const offset = `+${Math.max(0, span.startTimeMs - originMs)}ms`.padStart(8);
      const name = span.name.padEnd(22);
      const dur = `${span.durationMs}ms`.padStart(8);
      const st = span.status.toUpperCase().padEnd(5);

      const parts: string[] = [];
      const provider = strAttr(span, ['provider', 'agentId']);
      if (provider) parts.push(`provider=${provider}`);
      const model = strAttr(span, ['model', 'modelId', 'gen_ai.request.model']);
      if (model) parts.push(`model=${model}`);
      const ttft = numAttr(span, ['ttftMs', 'ttft_ms']);
      if (ttft !== undefined) parts.push(`ttft=${ttft}ms`);
      const inTok = numAttr(span, ['inputTokens', 'input_tokens', 'gen_ai.usage.input_tokens']);
      const outTok = numAttr(span, ['outputTokens', 'output_tokens', 'gen_ai.usage.output_tokens']);
      if (inTok !== undefined || outTok !== undefined) {
        parts.push(`tokens=${inTok ?? 0}/${outTok ?? 0}`);
      }
      if (span.errorCode) parts.push(`error=${span.errorCode}`);
      const roundKind = strAttr(span, ['roundKind', 'round_kind']);
      if (roundKind) parts.push(`round=${roundKind}`);
      const hookName = strAttr(span, ['hook', 'hookName']);
      if (hookName) parts.push(`hook=${hookName}`);

      process.stdout.write(`${offset}  ${name}  ${dur}  ${st}  ${parts.join(' ')}\n`);
    }
    process.stdout.write('\n');
  }

  // Aggregate metrics from spans + SQLite messages
  const ttftByProvider = new Map<string, number[]>();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalCostUsd = 0;
  let retryCount = 0;
  let rateLimitCount = 0;
  const errors: string[] = [];

  for (const span of sortedSpans) {
    const provider = strAttr(span, ['provider', 'agentId']) ?? 'unknown';
    if (span.name === 'adapter.first_token') {
      const ttft = numAttr(span, ['ttftMs', 'ttft_ms']) ?? span.durationMs;
      const list = ttftByProvider.get(provider) ?? [];
      list.push(ttft);
      ttftByProvider.set(provider, list);
    }
    if (span.name === 'adapter.retry') retryCount += 1;
    if (span.name === 'adapter.rate_limit') rateLimitCount += 1;
    if (span.status === 'error' || span.errorCode) {
      errors.push(`${span.name}[${provider}]: ${span.errorCode ?? 'error'}`);
    }
    if (span.name === 'adapter.complete') {
      totalInputTokens += numAttr(span, ['inputTokens', 'input_tokens', 'gen_ai.usage.input_tokens']) ?? 0;
      totalOutputTokens += numAttr(span, ['outputTokens', 'output_tokens', 'gen_ai.usage.output_tokens']) ?? 0;
      totalCachedTokens += numAttr(span, ['cachedTokens', 'cached_tokens']) ?? 0;
      totalCostUsd += numAttr(span, ['costUsd', 'estimatedCostUsd']) ?? 0;
    }
  }

  // Supplement from SQLite messages if trace spans didn't record token counts
  if (totalInputTokens === 0 && totalOutputTokens === 0 && dbDetails.messages.length > 0) {
    for (const msg of dbDetails.messages) {
      totalInputTokens += msg.inputTokens ?? 0;
      totalOutputTokens += msg.outputTokens ?? 0;
      totalCachedTokens += msg.cachedTokens ?? 0;
      totalCostUsd += msg.estimatedCostUsd ?? 0;
      if (msg.ttftMs !== null && msg.agentId && !ttftByProvider.has(msg.agentId)) {
        ttftByProvider.set(msg.agentId, [msg.ttftMs]);
      }
      if (msg.status === 'error' && msg.errorCode && errors.length === 0) {
        errors.push(`message[${msg.agentId ?? 'unknown'}]: ${msg.errorCode}`);
      }
    }
  }

  process.stdout.write('Metrics\n');
  process.stdout.write('-'.repeat(84) + '\n');
  if (ttftByProvider.size > 0) {
    const ttftSummary = [...ttftByProvider.entries()]
      .map(([p, vals]) => `${p}=${vals.map((v) => `${v}ms`).join(',')}`)
      .join(' | ');
    process.stdout.write(`TTFT         : ${ttftSummary}\n`);
  } else {
    process.stdout.write('TTFT         : n/a\n');
  }
  process.stdout.write(
    `Tokens       : input=${totalInputTokens}, output=${totalOutputTokens}, cached=${totalCachedTokens}\n`,
  );
  process.stdout.write(`Est. Cost    : $${totalCostUsd.toFixed(4)}\n`);
  process.stdout.write(`Retries      : ${retryCount} | Rate Limits: ${rateLimitCount}\n`);
  process.stdout.write(`Errors (${errors.length})   : ${errors.length > 0 ? errors.join('; ') : 'none'}\n`);
}

function cmdExport(runId: string, redact: boolean, outFile?: string): void {
  const config = loadConfig();
  const traceStore = new TraceStore({ dataDir: config.paths.dataDir });
  const spans = traceStore.readTrace(runId);
  const { run, rounds, messages } = readDbRunDetails(config.paths.dbPath, runId);

  if (!run && spans.length === 0) {
    throw new Error(`Run "${runId}" not found in SQLite or traces directory.`);
  }

  // Build deterministic MockProviderAdapter replay stubs grouped by provider
  const mockReplayOverrides: Partial<
    Record<
      ProviderId,
      Array<{
        kind: MessageRecord['kind'];
        status: MessageRecord['status'];
        customResponse: string;
        failWithCode: string | null;
        latencyMs: number | null;
      }>
    >
  > = {};

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.agentId) continue;
    const list = mockReplayOverrides[msg.agentId] ?? [];
    list.push({
      kind: msg.kind,
      status: msg.status,
      customResponse: sanitizeText(msg.content, redact),
      failWithCode: msg.errorCode,
      latencyMs: msg.latencyMs,
    });
    mockReplayOverrides[msg.agentId] = list;
  }

  const sanitizedMessages = messages.map((msg) => ({
    id: msg.id,
    roundId: msg.roundId,
    role: msg.role,
    kind: msg.kind,
    agentId: msg.agentId,
    transportMode: msg.transportMode,
    modelId: msg.modelId,
    stepRoleLabel: msg.stepRoleLabel,
    status: msg.status,
    errorCode: msg.errorCode,
    content:
      redact && msg.role === 'user'
        ? `[REDACTED_USER_PROMPT len=${msg.content.length}]`
        : sanitizeText(msg.content, redact),
    thinking: redact ? (msg.thinking ? `[REDACTED_THINKING len=${msg.thinking.length}]` : '') : sanitizeText(msg.thinking, false),
    parsedVerdictJson: msg.parsedVerdictJson ? sanitizeText(msg.parsedVerdictJson, redact) : null,
    inputTokens: msg.inputTokens,
    outputTokens: msg.outputTokens,
    cachedTokens: msg.cachedTokens,
    ttftMs: msg.ttftMs,
    latencyMs: msg.latencyMs,
    estimatedCostUsd: msg.estimatedCostUsd,
  }));

  const bundle = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    redacted: redact,
    run: run
      ? sanitizeValue(
          {
            id: run.id,
            mode: run.mode,
            quality: run.quality,
            selectedAgents: run.selectedAgents,
            moderatorAgent: run.moderatorAgent,
            promptBundleVersion: run.promptBundleVersion,
            status: run.status,
            currentRound: run.currentRound,
            errorCode: run.errorCode,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            configSnapshot: run.configSnapshot,
          },
          redact,
        )
      : null,
    rounds: rounds.map((r) => ({
      id: r.id,
      roundIndex: r.roundIndex,
      roundKind: r.roundKind,
      status: r.status,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
    })),
    messages: sanitizedMessages,
    spans: sanitizeValue(spans, redact),
    mockReplayOverrides,
  };

  const json = `${JSON.stringify(bundle, null, 2)}\n`;
  if (outFile) {
    const resolved = path.resolve(outFile);
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    fs.writeFileSync(resolved, json, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(resolved, 0o600);
    process.stderr.write(`Exported replay bundle to ${resolved}\n`);
  } else {
    process.stdout.write(json);
  }
}

function main(): void {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  if (!subcommand || subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  let runId = '';
  let redact = false;
  let outFile: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--redact') {
      redact = true;
    } else if (arg === '--out' || arg === '-o') {
      outFile = argv[i + 1];
      if (!outFile) throw new Error(`${arg} requires a file path.`);
      i += 1;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(USAGE);
      return;
    } else if (!arg.startsWith('-') && !runId) {
      runId = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!runId) {
    throw new Error(`Missing required <runId>. Usage:\n${USAGE}`);
  }

  if (subcommand === 'inspect') {
    cmdInspect(runId);
  } else if (subcommand === 'export') {
    cmdExport(runId, redact, outFile);
  } else {
    throw new Error(`Unknown subcommand "${subcommand}". Use "inspect" or "export".`);
  }
}

try {
  main();
} catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`trace error: ${msg}\n`);
  process.exit(1);
}
