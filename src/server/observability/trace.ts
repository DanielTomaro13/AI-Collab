import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { Logger } from '../logger.js';

export const TRACE_SPAN_NAMES = [
  'run.start',
  'round.start',
  'adapter.spawn',
  'adapter.first_token',
  'adapter.rate_limit',
  'adapter.retry',
  'adapter.complete',
  'hook.exec',
  'run.complete',
] as const;

export type TraceSpanName = (typeof TRACE_SPAN_NAMES)[number];
export const TraceSpanNameSchema = z.enum(TRACE_SPAN_NAMES);

export type TraceAttributeValue = string | number | boolean | null;

export interface TraceSpan {
  schemaVersion: 1;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  runId: string;
  threadId?: string;
  name: TraceSpanName;
  kind: 'internal' | 'client';
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  status: 'ok' | 'error';
  errorCode?: string;
  attributes: Record<string, TraceAttributeValue>;
}

export interface EmitSpanOptions {
  parentSpanId?: string;
  kind?: 'internal' | 'client';
  startTimeMs?: number;
  endTimeMs?: number;
  status?: 'ok' | 'error';
  errorCode?: string;
  attributes?: Record<string, unknown>;
}

export interface StartSpanOptions {
  parentSpanId?: string;
  kind?: 'internal' | 'client';
  attributes?: Record<string, unknown>;
}

export interface ActiveSpan {
  readonly spanId: string;
  readonly name: TraceSpanName;
  readonly startTimeMs: number;
  end(opts?: {
    status?: 'ok' | 'error';
    errorCode?: string;
    attributes?: Record<string, unknown>;
  }): TraceSpan;
}

export interface RunTracerOptions {
  runId: string;
  filePath: string;
  threadId?: string;
  traceId?: string;
  includeContent?: boolean;
  logger?: Logger;
}

export interface TraceStoreOptions {
  dataDir: string;
  includeContent?: boolean;
  logger?: Logger;
  maxFiles?: number;
  maxAgeDays?: number;
}

export interface PruneTracesResult {
  deletedCount: number;
  keptCount: number;
}

const SAFE_RUN_ID_SCHEMA = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]{1,128}$/, 'Invalid runId format for trace file');

const CONTENT_ATTRIBUTE_KEYS = new Set<string>([
  'prompt',
  'systemPrompt',
  'system_prompt',
  'response',
  'content',
  'thinking',
  'fullText',
  'full_text',
  'text',
  'delta',
  'gen_ai.prompt',
  'gen_ai.completion',
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
]);

const MS_PER_DAY = 86_400_000;

function generateTraceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

function generateSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

function validateRunId(runId: string): string {
  const parsed = SAFE_RUN_ID_SCHEMA.safeParse(runId);
  if (!parsed.success) {
    throw new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: `Invalid runId for trace: "${runId}"`,
      status: 400,
      retryable: false,
    });
  }
  return parsed.data;
}

function ensureSecureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(dirPath, 0o700);
}

function sanitizeAttributes(
  raw: Record<string, unknown> | undefined,
  includeContent: boolean,
): Record<string, TraceAttributeValue> {
  const clean: Record<string, TraceAttributeValue> = {};
  if (!raw) {
    return clean;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (!includeContent && CONTENT_ATTRIBUTE_KEYS.has(key)) {
      continue;
    }

    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value === null
    ) {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        continue;
      }
      clean[key] = value;
    } else if (Array.isArray(value)) {
      clean[key] = value.map((item) => String(item)).join(',');
    }
  }

  return clean;
}

function inferSpanKind(name: TraceSpanName): 'internal' | 'client' {
  return name.startsWith('adapter.') ? 'client' : 'internal';
}

export class RunTracer {
  readonly runId: string;
  readonly traceId: string;
  readonly filePath: string;
  readonly threadId?: string;
  readonly includeContent: boolean;

  private readonly logger?: Logger;
  private readonly spans: TraceSpan[] = [];
  private fileInitialized = false;
  private writeFailed = false;

  constructor(opts: RunTracerOptions) {
    this.runId = validateRunId(opts.runId);
    this.traceId = opts.traceId ?? generateTraceId();
    this.filePath = opts.filePath;
    this.threadId = opts.threadId;
    this.includeContent = opts.includeContent ?? false;
    this.logger = opts.logger;
  }

  emit(name: TraceSpanName, opts: EmitSpanOptions = {}): TraceSpan {
    const validatedName = TraceSpanNameSchema.parse(name);
    const now = Date.now();
    const startTimeMs = opts.startTimeMs ?? now;
    const endTimeMs = opts.endTimeMs ?? now;
    const durationMs = Math.max(0, endTimeMs - startTimeMs);

    const span: TraceSpan = {
      schemaVersion: 1,
      traceId: this.traceId,
      spanId: generateSpanId(),
      ...(opts.parentSpanId ? { parentSpanId: opts.parentSpanId } : {}),
      runId: this.runId,
      ...(this.threadId ? { threadId: this.threadId } : {}),
      name: validatedName,
      kind: opts.kind ?? inferSpanKind(validatedName),
      startTimeMs,
      endTimeMs,
      durationMs,
      status: opts.status ?? (opts.errorCode ? 'error' : 'ok'),
      ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
      attributes: sanitizeAttributes(opts.attributes, this.includeContent),
    };

    this.writeSpan(span);
    this.spans.push(span);
    return span;
  }

  startSpan(name: TraceSpanName, opts: StartSpanOptions = {}): ActiveSpan {
    const validatedName = TraceSpanNameSchema.parse(name);
    const spanId = generateSpanId();
    const startTimeMs = Date.now();
    let ended = false;

    return {
      spanId,
      name: validatedName,
      startTimeMs,
      end: (endOpts = {}): TraceSpan => {
        if (ended) {
          throw new AppError({
            code: ERROR_CODES.INTERNAL_ERROR,
            message: `Trace span "${validatedName}" (${spanId}) already ended`,
            status: 500,
            retryable: false,
          });
        }
        ended = true;

        const endTimeMs = Date.now();
        const mergedAttributes = {
          ...opts.attributes,
          ...endOpts.attributes,
        };

        const span: TraceSpan = {
          schemaVersion: 1,
          traceId: this.traceId,
          spanId,
          ...(opts.parentSpanId ? { parentSpanId: opts.parentSpanId } : {}),
          runId: this.runId,
          ...(this.threadId ? { threadId: this.threadId } : {}),
          name: validatedName,
          kind: opts.kind ?? inferSpanKind(validatedName),
          startTimeMs,
          endTimeMs,
          durationMs: Math.max(0, endTimeMs - startTimeMs),
          status: endOpts.status ?? (endOpts.errorCode ? 'error' : 'ok'),
          ...(endOpts.errorCode ? { errorCode: endOpts.errorCode } : {}),
          attributes: sanitizeAttributes(mergedAttributes, this.includeContent),
        };

        this.writeSpan(span);
        this.spans.push(span);
        return span;
      },
    };
  }

  getSpans(): TraceSpan[] {
    return [...this.spans];
  }

  async flush(): Promise<void> {
    // Spans are appended synchronously via appendFileSync so no buffered data can be lost on crash.
  }

  /** A trace is only a record: a full disk or a missing folder must not stop the run it describes. */
  private writeSpan(span: TraceSpan): void {
    try {
      if (!this.fileInitialized) ensureSecureDir(path.dirname(this.filePath));
      fs.appendFileSync(this.filePath, `${JSON.stringify(span)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (!this.fileInitialized) fs.chmodSync(this.filePath, 0o600);
      this.fileInitialized = true;
    } catch (err) {
      if (!this.writeFailed) logTraceFailure(this.logger, this.runId, err);
      this.writeFailed = true;
    }
  }
}

function logTraceFailure(logger: Logger | undefined, runId: string | null, err: unknown): void {
  logger?.warn('trace_file_failed', { runId, error: err instanceof Error ? err.message : String(err) });
}

export class TraceStore {
  readonly tracesDir: string;
  readonly includeContent: boolean;
  readonly maxFiles: number;
  readonly maxAgeDays: number;
  private readonly logger?: Logger;

  constructor(opts: TraceStoreOptions) {
    this.tracesDir = path.join(path.resolve(opts.dataDir), 'traces');
    this.includeContent = opts.includeContent ?? false;
    this.maxFiles = Math.max(1, Math.floor(opts.maxFiles ?? 100));
    this.maxAgeDays = Math.max(1, opts.maxAgeDays ?? 14);
    this.logger = opts.logger;
    this.prepareDir(null);
  }

  private prepareDir(runId: string | null): void {
    try {
      ensureSecureDir(this.tracesDir);
      this.pruneTraces();
    } catch (err) {
      logTraceFailure(this.logger, runId, err);
    }
  }

  getTracePath(runId: string): string {
    const safeId = validateRunId(runId);
    return path.join(this.tracesDir, `${safeId}.jsonl`);
  }

  hasTrace(runId: string): boolean {
    const filePath = this.getTracePath(runId);
    return fs.existsSync(filePath);
  }

  createRunTracer(
    runId: string,
    opts?: { threadId?: string; traceId?: string; includeContent?: boolean },
  ): RunTracer {
    this.prepareDir(runId);

    const filePath = this.getTracePath(runId);
    return new RunTracer({
      runId,
      filePath,
      threadId: opts?.threadId,
      traceId: opts?.traceId,
      includeContent: opts?.includeContent ?? this.includeContent,
      logger: this.logger,
    });
  }

  readTrace(runId: string): TraceSpan[] {
    const filePath = this.getTracePath(runId);
    if (!fs.existsSync(filePath)) {
      return [];
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const spans: TraceSpan[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as TraceSpan;
        if (parsed && typeof parsed === 'object' && typeof parsed.name === 'string') {
          spans.push(parsed);
        }
      } catch {
        // Ignore truncated/corrupted trailing line from an abrupt crash.
      }
    }

    return spans;
  }

  /**
   * Rolling retention cleanup: deletes trace files older than `maxAgeDays`
   * and enforces at most `maxFiles` most recent `.jsonl` files.
   */
  pruneTraces(nowMs: number = Date.now()): PruneTracesResult {
    if (!fs.existsSync(this.tracesDir)) {
      return { deletedCount: 0, keptCount: 0 };
    }

    const cutoffMs = nowMs - this.maxAgeDays * MS_PER_DAY;
    const entries = fs.readdirSync(this.tracesDir);
    const files: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const fullPath = path.join(this.tracesDir, name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        files.push({ name, fullPath, mtimeMs: stat.mtimeMs });
      } catch {
        // File removed concurrently.
      }
    }

    let deletedCount = 0;
    const withinAge: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

    for (const file of files) {
      if (file.mtimeMs < cutoffMs) {
        if (this.safeUnlink(file.fullPath)) {
          deletedCount += 1;
        }
      } else {
        withinAge.push(file);
      }
    }

    // Keep most recent `maxFiles` sorted by mtimeMs desc, then filename desc for determinism.
    withinAge.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    const toDelete = withinAge.slice(this.maxFiles);
    for (const file of toDelete) {
      if (this.safeUnlink(file.fullPath)) {
        deletedCount += 1;
      }
    }

    const keptCount = Math.min(withinAge.length, this.maxFiles);
    return { deletedCount, keptCount };
  }

  private safeUnlink(filePath: string): boolean {
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      return false;
    }
  }
}
