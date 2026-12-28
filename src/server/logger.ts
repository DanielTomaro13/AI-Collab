import fs from 'node:fs';
import path from 'node:path';
import type { LogLevel } from './config.js';
import { redactSecrets } from './hooks/secret-guard.js';

export type { LogLevel };

export const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_RE = /cookie|authorization|token|secret|key|password|pin|vapid/i;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]+/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bxai-[A-Za-z0-9_-]+/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bAIza[A-Za-z0-9_-]+/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9_]+/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `Bearer ${REDACTED}`,
  },
  {
    pattern: /__Host-ai_collab_session=[^;\s]+/g,
    replacement: `__Host-ai_collab_session=${REDACTED}`,
  },
];

export function redactString(str: string): string {
  let out = str;
  for (const { pattern, replacement } of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return redactSecrets(out).redactedText;
}

const HOME_DIR_PATH_RE = /\/(?:Users|home)\/[^\s/:\'"]+/g;

/** Sanitize provider/CLI error text before it is persisted or streamed over SSE. */
export function sanitizePublicErrorDetail(message: string): string {
  return redactString(message).replace(HOME_DIR_PATH_RE, '<redacted-home>').slice(0, 500);
}

function redactValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return redactString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'symbol' || typeof value === 'function') {
    return `[${typeof value}]`;
  }

  if (depth > 16) {
    return '[MaxDepth]';
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }

  if (value instanceof RegExp) {
    return value.toString();
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    if (value instanceof Error) {
      const errObj: Record<string, unknown> = {
        name: redactString(value.name),
        message: redactString(value.message),
      };
      if (value.stack) {
        errObj.stack = redactString(value.stack);
      }
      for (const key of Object.keys(value)) {
        const prop = (value as unknown as Record<string, unknown>)[key];
        errObj[key] = SENSITIVE_KEY_RE.test(key)
          ? REDACTED
          : redactValue(prop, seen, depth + 1);
      }
      return errObj;
    }

    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen, depth + 1));
    }

    if (value instanceof Map) {
      const mapObj: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        const keyStr = String(k);
        mapObj[keyStr] = SENSITIVE_KEY_RE.test(keyStr)
          ? REDACTED
          : redactValue(v, seen, depth + 1);
      }
      return mapObj;
    }

    if (value instanceof Set) {
      return Array.from(value).map((item) => redactValue(item, seen, depth + 1));
    }

    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
      return `[Binary ${value.byteLength} bytes]`;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactValue(v, seen, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

export function redactObject<T>(obj: T): T {
  return redactValue(obj, new WeakSet<object>(), 0) as T;
}

export interface Logger {
  readonly level: LogLevel;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  /** Max size per log file before rotating (default: 5 MiB). */
  maxFileBytes?: number;
  /** Number of rotated backup files to retain (default: 3). */
  maxFiles?: number;
  /** Override stdout writer (primarily for tests). */
  stdoutWriter?: (line: string) => void;
}

class RotatingFileSink {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private dirReady = false;
  private filePermsHardened = false;

  constructor(filePath: string, maxBytes: number, maxFiles: number) {
    this.filePath = filePath;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    try {
      if (fs.existsSync(this.filePath)) {
        fs.chmodSync(this.filePath, 0o600);
        this.filePermsHardened = true;
      }
    } catch {
      // Ignore chmod failures on restricted filesystems
    }
  }

  write(line: string): void {
    try {
      if (!this.dirReady) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(path.dirname(this.filePath), 0o700);
        } catch {
          // Ignore chmod failures on restricted filesystems
        }
        this.dirReady = true;
      }

      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));

      const fd = fs.openSync(this.filePath, 'a', 0o600);
      try {
        fs.writeSync(fd, line, undefined, 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      if (!this.filePermsHardened) {
        try {
          fs.chmodSync(this.filePath, 0o600);
        } catch {
          // Ignore chmod failures on restricted filesystems
        }
        this.filePermsHardened = true;
      }
    } catch {
      // Never crash the server due to log file I/O errors
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    let currentSize = 0;
    try {
      currentSize = fs.statSync(this.filePath).size;
    } catch {
      return;
    }

    if (currentSize + incomingBytes <= this.maxBytes) {
      return;
    }

    // Remove oldest backup and shift existing backups up by 1
    for (let i = this.maxFiles; i >= 1; i--) {
      const src = i === 1 ? this.filePath : `${this.filePath}.${i - 1}`;
      const dst = `${this.filePath}.${i}`;
      try {
        if (fs.existsSync(src)) {
          if (i === this.maxFiles && fs.existsSync(dst)) {
            fs.unlinkSync(dst);
          }
          fs.renameSync(src, dst);
          try {
            fs.chmodSync(dst, 0o600);
          } catch {
            // Best-effort
          }
        }
      } catch {
        // Best-effort rotation
      }
    }
    this.filePermsHardened = false;
  }
}

function buildLogger(
  level: LogLevel,
  bindings: Record<string, unknown>,
  fileSink: RotatingFileSink | null,
  stdoutWriter: (line: string) => void,
): Logger {
  const minWeight = LOG_LEVEL_WEIGHT[level];

  const emit = (entryLevel: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (LOG_LEVEL_WEIGHT[entryLevel] < minWeight) return;

    const merged: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: entryLevel,
      msg: redactString(msg),
    };

    if (Object.keys(bindings).length > 0) {
      const cleanBindings = redactObject(bindings);
      for (const [k, v] of Object.entries(cleanBindings)) {
        if (k !== 'ts' && k !== 'level' && k !== 'msg') {
          merged[k] = v;
        }
      }
    }

    if (fields && Object.keys(fields).length > 0) {
      const cleanFields = redactObject(fields);
      for (const [k, v] of Object.entries(cleanFields)) {
        if (k !== 'ts' && k !== 'level' && k !== 'msg') {
          merged[k] = v;
        }
      }
    }

    const line = `${JSON.stringify(merged)}\n`;
    stdoutWriter(line);
    if (fileSink) {
      fileSink.write(line);
    }
  };

  return {
    level,
    debug(msg, fields) {
      emit('debug', msg, fields);
    },
    info(msg, fields) {
      emit('info', msg, fields);
    },
    warn(msg, fields) {
      emit('warn', msg, fields);
    },
    error(msg, fields) {
      emit('error', msg, fields);
    },
    child(childBindings: Record<string, unknown>): Logger {
      return buildLogger(level, { ...bindings, ...childBindings }, fileSink, stdoutWriter);
    },
  };
}

export function createLogger(
  level: LogLevel = 'info',
  logFilePath?: string,
  options?: LoggerOptions,
): Logger {
  const maxFileBytes = options?.maxFileBytes ?? 5 * 1024 * 1024;
  const maxFiles = options?.maxFiles ?? 3;
  const fileSink = logFilePath ? new RotatingFileSink(logFilePath, maxFileBytes, maxFiles) : null;
  const stdoutWriter = options?.stdoutWriter ?? ((line: string) => process.stdout.write(line));

  return buildLogger(level, {}, fileSink, stdoutWriter);
}
