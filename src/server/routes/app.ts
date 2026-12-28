import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { AccessLimitPatchSchema } from '../../shared/access.js';
import { AppError, ERROR_CODES, type ApiErrorEnvelope } from '../../shared/errors.js';
import {
  AttachmentInputSchema,
  CouncilConfigSchema,
  MAX_AGENTS_PER_RUN,
  PlanCheckSchema,
  PlanDecisionSchema,
  ProviderIdSchema,
  QualityTierSchema,
  RelayStepConfigSchema,
  RunModeSchema,
  RoutingPolicySchema,
  type AttachmentRecord,
  type MessageRecord,
  type RunRoundRecord,
  type ThreadRecord,
} from '../../shared/types.js';
import { AssignWorkSchema } from '../../shared/workload.js';
import { assertProjectExists, getAccessOverview } from '../access.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { AppConfig } from '../config.js';
import { RunConflictError, type Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { TraceStore } from '../observability/trace.js';
import type { ThreadEventBus } from '../orchestrator/event-bus.js';
import type { OrchestrationEngine } from '../orchestrator/engine.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';
import { validatePushEndpointWithDns, type WebPushService } from '../push/web-push.js';
import {
  PairingRateLimiter,
  SESSION_TTL_MS,
  SessionStreamRegistry,
  burnActivePairingCodes,
  clearSessionCookie,
  createPairingOffer,
  evaluateRequestAuth,
  generateOpaqueToken,
  getRemoteAddress,
  requireAuth,
  requireAutomationToken,
  resolvePublicBaseUrl,
  setSessionCookie,
  sha256Hex,
  timingSafeStringEqual,
  verifyTailscaleIdentity,
  type AuthContext,
  type AuthDeps,
} from '../security/auth.js';
import {
  apiBodyLimitMiddleware,
  applySecurityHeaders,
  csrfAndOriginMiddleware,
  funnelFailSafeMiddleware,
  hostAllowlistMiddleware,
  securityHeadersMiddleware,
} from '../security/middleware.js';
import { registerUsageRoutes } from './usage.js';

const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
const DEV_LOCAL_SESSION_ID = 'dev-local-session';

type AppVariables = {
  auth: AuthContext;
};

export interface CreateAppDeps {
  config: AppConfig;
  repo: Repository;
  adapters: AdapterRegistryLike;
  eventBus: ThreadEventBus;
  engine: OrchestrationEngine;
  traceStore: TraceStore;
  pushService: WebPushService;
  logger: Logger;
  cliToken?: string | null;
  getBoundPort?: () => number | undefined;
  publicDir?: string;
  pairingRateLimiter?: PairingRateLimiter;
  streamRegistry?: SessionStreamRegistry;
  sseHeartbeatIntervalMs?: number;
}

export interface CreateAppResult {
  app: Hono<{ Variables: AppVariables }>;
  closeAllStreams: () => number;
  streamRegistry: SessionStreamRegistry;
}

// =============================================================================
// Zod Request Schemas
// =============================================================================

const PairRequestSchema = z
  .object({
    token: z.string().min(16).max(512).optional(),
    pin: z
      .string()
      .trim()
      .regex(/^[0-9]{4,12}$/, 'PIN must be numeric')
      .optional(),
    deviceLabel: z.string().trim().min(1).max(100).optional(),
  })
  .refine((v) => Boolean(v.token || v.pin), {
    message: 'Either token or pin is required.',
  });

const CreateTokenSchema = z.object({
  label: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(['shortcuts:ask'])).min(1).default(['shortcuts:ask']),
});

const CreateProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    kind: z.enum(['user_default', 'project']),
    contentMd: z.string().max(4000).default(''),
  })
  .refine((v) => v.kind !== 'user_default' || v.contentMd.length <= 2000, {
    message: 'User default profile content must be 2000 characters or fewer.',
    path: ['contentMd'],
  });

const UpdateProfileSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  contentMd: z.string().max(4000).optional(),
});

const CreateThreadSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  defaultAgents: z.array(ProviderIdSchema).min(1).max(MAX_AGENTS_PER_RUN).optional(),
  defaultMode: RunModeSchema.optional(),
  defaultQuality: QualityTierSchema.optional(),
  councilConfig: CouncilConfigSchema.partial().optional(),
  relayConfig: z.array(RelayStepConfigSchema).max(6).optional(),
  briefMd: z.string().max(6000).optional(),
  profileId: z.string().min(1).max(128).nullable().optional(),
  useUserProfile: z.boolean().optional(),
  workspaceId: z.string().min(1).max(128).nullable().optional(),
  webAccess: z.boolean().optional(),
  planCheck: PlanCheckSchema.optional(),
});

const UpdateThreadSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  defaultAgents: z.array(ProviderIdSchema).min(1).max(MAX_AGENTS_PER_RUN).optional(),
  defaultMode: RunModeSchema.optional(),
  defaultQuality: QualityTierSchema.optional(),
  councilConfig: CouncilConfigSchema.optional(),
  relayConfig: z.array(RelayStepConfigSchema).max(6).optional(),
  profileId: z.string().min(1).max(128).nullable().optional(),
  useUserProfile: z.boolean().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  workspaceId: z.string().min(1).max(128).nullable().optional(),
  webAccess: z.boolean().optional(),
  planCheck: PlanCheckSchema.optional(),
});

const UpdateBriefSchema = z.object({
  briefMd: z.string().max(6000),
});

const MarkReadSchema = z.object({
  lastReadSeq: z.number().int().min(0).optional(),
  seq: z.number().int().min(0).optional(),
});

const StartRunSchema = z
  .object({
    content: z.string().max(100_000).optional(),
    prompt: z.string().max(100_000).optional(),
    mode: RunModeSchema.optional(),
    quality: QualityTierSchema.optional(),
    selectedAgents: z.array(ProviderIdSchema).min(1).max(MAX_AGENTS_PER_RUN).optional(),
    councilConfig: CouncilConfigSchema.partial().optional(),
    relayConfig: z.array(RelayStepConfigSchema).max(6).optional(),
    routing: RoutingPolicySchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
    attachments: z.array(AttachmentInputSchema).max(4).optional(),
    parentTurnId: z.string().min(1).max(128).nullable().optional(),
    forkedFromRunId: z.string().min(1).max(128).nullable().optional(),
  })
  .refine(
    (v) =>
      ((v.content ?? v.prompt ?? '').trim().length > 0) ||
      Boolean(v.attachments && v.attachments.length > 0),
    { message: 'Prompt content or at least one attachment is required.' },
  );

const StopRunSchema = z
  .object({
    agentId: ProviderIdSchema.optional(),
    reason: z.string().max(200).optional(),
  })
  .optional();

const InterjectRunSchema = z.object({
  content: z.string().trim().min(1).max(20_000),
  mode: z.enum(['steer', 'interrupt']).default('steer'),
});

const AnotherRoundSchema = z
  .object({
    steerPrompt: z.string().trim().max(10_000).optional(),
  })
  .optional();

const SynthesizeRunSchema = z
  .object({
    moderator: ProviderIdSchema.optional(),
  })
  .optional();

const PromoteRunSchema = z
  .object({
    councilConfig: CouncilConfigSchema.partial().optional(),
  })
  .optional();

const EscalateRunSchema = z
  .object({
    routing: RoutingPolicySchema.optional(),
    mode: RunModeSchema.optional(),
  })
  .optional();

const AddAgentSchema = z.object({
  agentId: ProviderIdSchema,
});

const RelayResumeSchema = z.object({
  action: z.enum(['retry', 'skip']),
});

const RetryMessageSchema = z
  .object({
    forceApiFallback: z.boolean().optional(),
    transportOverride: z.enum(['cli-oneshot', 'acp-stdio', 'api', 'mock']).optional(),
  })
  .optional();

const StarMessageSchema = z.object({
  starred: z.boolean(),
});

const ResolveDecisionSchema = z.object({
  optionId: z.string().trim().min(1).max(64),
});

const PushSubscriptionNestedSchema = z.object({
  endpoint: z.string().min(1).max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512),
  }),
});

const PushSubscribeSchema = z.union([
  z.object({ subscription: PushSubscriptionNestedSchema }),
  PushSubscriptionNestedSchema,
  z.object({
    endpoint: z.string().min(1).max(2048),
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512),
  }),
]);

const PushUnsubscribeSchema = z.object({
  endpoint: z.string().min(1).max(2048),
});

const ShortcutsAskSchema = z.object({
  prompt: z.string().trim().min(1).max(50_000),
  agents: z.array(ProviderIdSchema).min(1).max(MAX_AGENTS_PER_RUN).optional(),
  mode: RunModeSchema.optional(),
  quality: QualityTierSchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
});

// =============================================================================
// Helpers
// =============================================================================

const HOME_DIR_PATH_RE = new RegExp('/(?:' + 'Users' + '|' + 'home' + ')/[^\\s/:\'"]+', 'g');

function sanitizePublicErrorMessage(message: string): string {
  // Redact absolute user home paths so internal filesystem layout never leaks
  return message.replace(HOME_DIR_PATH_RE, '<redacted-home>').slice(0, 500);
}

async function parseJsonBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text.trim().length === 0 ? {} : JSON.parse(text);
  } catch {
    throw new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Invalid JSON request body.',
      status: 400,
      retryable: false,
    });
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 4)
      .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
      .join('; ');
    throw new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: detail || 'Request validation failed.',
      status: 400,
      retryable: false,
    });
  }

  return parsed.data;
}

function getExtensionForMime(mimeType: string): string {
  switch (mimeType) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    default:
      return '.bin';
  }
}

function persistAttachmentsToDisk(
  attachmentsDir: string,
  inputs: ReadonlyArray<z.infer<typeof AttachmentInputSchema>>,
): Array<{
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  createdAt: number;
}> {
  if (inputs.length === 0) return [];

  fs.mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(attachmentsDir, 0o700);
  } catch {
    // Best-effort
  }

  const canonicalDir = fs.realpathSync(attachmentsDir);
  const now = Date.now();
  const saved: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    storagePath: string;
    createdAt: number;
  }> = [];

  for (const item of inputs) {
    const buffer = Buffer.from(item.dataBase64, 'base64');
    if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Attachment exceeds maximum allowed decoded size (5 MB) or is empty.',
        status: 400,
        retryable: false,
      });
    }

    const id = crypto.randomUUID();
    const ext = getExtensionForMime(item.mimeType);
    const storagePath = path.join(canonicalDir, `${id}${ext}`);

    fs.writeFileSync(storagePath, buffer, { mode: 0o600 });
    try {
      fs.chmodSync(storagePath, 0o600);
    } catch {
      // Best-effort
    }

    saved.push({
      id,
      filename: item.filename.replace(/[/\\\0]/g, '_').slice(0, 200),
      mimeType: item.mimeType,
      sizeBytes: buffer.length,
      storagePath,
      createdAt: now,
    });
  }

  return saved;
}

function formatThreadMarkdownExport(
  thread: ThreadRecord,
  messages: readonly MessageRecord[],
): string {
  const lines: string[] = [
    `# ${thread.title}`,
    '',
    `- **Thread ID:** \`${thread.id}\``,
    `- **Default Mode:** ${thread.defaultMode}`,
    `- **Agents:** ${thread.defaultAgents.join(', ')}`,
    `- **Exported:** ${new Date().toISOString()}`,
    '',
  ];

  if (thread.briefMd.trim().length > 0) {
    lines.push('## Room Brief', '', thread.briefMd.trim(), '', '---', '');
  }

  lines.push('## Conversation', '');

  for (const msg of messages) {
    const timestamp = new Date(msg.createdAt).toISOString();
    let heading: string;
    if (msg.role === 'user') {
      heading = msg.kind === 'interjection' ? `### User Steer (${timestamp})` : `### User (${timestamp})`;
    } else if (msg.kind === 'synthesis') {
      heading = `### Synthesis — ${msg.agentId ?? 'Moderator'} (${timestamp})`;
    } else if (msg.kind === 'critique') {
      heading = `### Critique — ${msg.agentId ?? 'Agent'} (${timestamp})`;
    } else if (msg.kind === 'relay_step') {
      heading = `### Relay (${msg.stepRoleLabel ?? 'Step'}) — ${msg.agentId ?? 'Agent'} (${timestamp})`;
    } else {
      heading = `### ${msg.agentId ?? 'Assistant'} (${timestamp})`;
    }

    lines.push(heading, '');
    if (msg.content.trim().length > 0) {
      lines.push(msg.content.trim(), '');
    } else if (msg.errorCode) {
      lines.push(`*Error (${msg.errorCode})*`, '');
    }
  }

  return `${lines.join('\n')}\n`;
}

function getMimeTypeForStaticFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.ico':
      return 'image/x-icon';
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

function resolveSafeStaticFile(canonicalRoot: string, reqPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }

  if (decoded.includes('\0')) return null;

  const trimmed = decoded.replace(/^\/+/, '');
  if (trimmed.length === 0) return null;

  const candidate = path.resolve(canonicalRoot, trimmed);
  if (candidate !== canonicalRoot && !candidate.startsWith(`${canonicalRoot}${path.sep}`)) {
    return null;
  }

  try {
    const real = fs.realpathSync(candidate);
    if (real !== canonicalRoot && !real.startsWith(`${canonicalRoot}${path.sep}`)) {
      return null;
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function ensureDevSessionForPush(repo: Repository): string {
  const existing = repo.getSession(DEV_LOCAL_SESSION_ID);
  if (existing && existing.revokedAt === null) {
    return existing.id;
  }
  const created = repo.createSession({
    id: existing ? crypto.randomUUID() : DEV_LOCAL_SESSION_ID,
    tokenHash: sha256Hex(`dev-push-${crypto.randomUUID()}`),
    deviceLabel: 'Local Dev',
    tailscaleLogin: null,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return created.id;
}

// =============================================================================
// Hono Application Factory
// =============================================================================

export function createApp(deps: CreateAppDeps): CreateAppResult {
  const {
    config,
    repo,
    adapters,
    eventBus,
    engine,
    traceStore,
    pushService,
    logger,
    cliToken,
    getBoundPort,
  } = deps;

  const pairingRateLimiter = deps.pairingRateLimiter ?? new PairingRateLimiter();
  const streamRegistry = deps.streamRegistry ?? new SessionStreamRegistry();
  const heartbeatIntervalMs = deps.sseHeartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;
  const publicDir = deps.publicDir ?? path.resolve(process.cwd(), 'dist', 'public');

  const authDeps: AuthDeps = {
    config,
    repo,
    logger,
    cliToken,
    getBoundPort,
  };

  const app = new Hono<{ Variables: AppVariables }>();

  // ---------------------------------------------------------------------------
  // Global Security Middleware Chain
  // ---------------------------------------------------------------------------

  app.use('*', securityHeadersMiddleware());
  app.use('*', funnelFailSafeMiddleware(logger));
  app.use('*', hostAllowlistMiddleware(config, logger, getBoundPort));
  app.use('/api/*', csrfAndOriginMiddleware(config, logger, getBoundPort));
  app.use('/api/*', apiBodyLimitMiddleware());

  // ---------------------------------------------------------------------------
  // Global Error & 404 Handlers (Sanitized, Zero Leakage)
  // ---------------------------------------------------------------------------

  app.onError((err, c) => {
    applySecurityHeaders(c);

    if (err instanceof RunConflictError) {
      return c.json(
        {
          ...err.toEnvelope(),
          activeRunId: err.activeRunId,
        },
        409,
      );
    }

    if (err instanceof AppError) {
      const envelope = err.toEnvelope();
      envelope.error.message = sanitizePublicErrorMessage(envelope.error.message);
      const status = (err.status >= 400 && err.status <= 599 ? err.status : 500) as
        | 400
        | 401
        | 402
        | 403
        | 404
        | 409
        | 413
        | 415
        | 422
        | 429
        | 500
        | 503;
      return c.json(envelope, status);
    }

    if (err instanceof z.ZodError) {
      const envelope: ApiErrorEnvelope = {
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'Request validation failed.',
          retryable: false,
        },
      };
      return c.json(envelope, 400);
    }

    logger.error('unhandled_http_error', {
      method: c.req.method,
      path: c.req.path,
      error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
    });

    const fallback: ApiErrorEnvelope = {
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal server error.',
        retryable: true,
      },
    };
    return c.json(fallback, 500);
  });

  app.notFound((c) => {
    applySecurityHeaders(c);
    if (c.req.path.startsWith('/api/')) {
      const env: ApiErrorEnvelope = {
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'API endpoint not found.',
          retryable: false,
        },
      };
      return c.json(env, 404);
    }
    return c.text('Not Found', 404);
  });

  // ---------------------------------------------------------------------------
  // 1. Minimal Unauthenticated Health
  // ---------------------------------------------------------------------------

  app.get('/api/health', (c) => {
    return c.json({ status: 'ok' });
  });

  // ---------------------------------------------------------------------------
  // 2. Auth & Pairing Endpoints
  // ---------------------------------------------------------------------------

  app.get('/api/auth/status', (c) => {
    const authRes = evaluateRequestAuth(c, authDeps);

    if (!authRes.ok && authRes.error.code === ERROR_CODES.TAILSCALE_USER_DENIED) {
      return c.json(authRes.error.toEnvelope(), 403);
    }

    if (authRes.ok) {
      const tailscaleOrigin = config.publicUrl ?? null;
      return c.json({
        authenticated: true,
        pairingRequired: false,
        devNoAuth: authRes.auth.kind === 'dev_no_auth',
        tailscaleLogin: authRes.auth.tailscaleLogin,
        tailscaleUser: authRes.auth.tailscaleLogin,
        sessionId: authRes.auth.sessionId,
        deviceLabel: authRes.auth.deviceLabel,
        publicUrl: config.publicUrl,
        tailscaleOrigin,
      });
    }

    const tsCheck = verifyTailscaleIdentity(c, config);
    const tsLogin = tsCheck.ok ? tsCheck.login : null;

    return c.json({
      authenticated: false,
      pairingRequired: true,
      devNoAuth: false,
      tailscaleLogin: tsLogin,
      tailscaleUser: tsLogin,
      sessionId: null,
      deviceLabel: null,
    });
  });

  app.post('/api/auth/pair', async (c) => {
    // Enforce Layer 1 Tailscale identity before accepting any pairing attempt
    const tsCheck = verifyTailscaleIdentity(c, config);
    if (!tsCheck.ok) {
      logger.warn('pair_tailscale_denied', { reason: tsCheck.reason });
      return c.json(tsCheck.error.toEnvelope(), 403);
    }

    const remoteIp = getRemoteAddress(c) ?? '127.0.0.1';
    const rateCheck = pairingRateLimiter.check(remoteIp);
    if (!rateCheck.allowed) {
      logger.warn('pair_rate_limited', { remoteIp });
      throw new AppError({
        code: ERROR_CODES.AUTH_PIN_LOCKED,
        message: 'Too many pairing attempts. Wait before trying again.',
        status: 429,
        retryable: true,
      });
    }

    const body = await parseJsonBody(c, PairRequestSchema);
    pairingRateLimiter.record(remoteIp);

    const kind: 'qr' | 'pin' = body.token ? 'qr' : 'pin';
    const candidate = (body.token ?? body.pin ?? '').trim();
    const candidateHash = sha256Hex(candidate);

    const consumed = repo.verifyAndConsumePairingCode({
      kind,
      matcher: (storedHash) => timingSafeStringEqual(storedHash, candidateHash),
    });

    if (!consumed.ok) {
      logger.warn('pair_code_failed', {
        kind,
        reason: consumed.reason,
        attemptsRemaining: consumed.attemptsRemaining,
      });
      if (consumed.reason === 'locked') {
        throw new AppError({
          code: ERROR_CODES.AUTH_PIN_LOCKED,
          message: 'Pairing code locked after 5 failed attempts. Generate a new pairing code on your Mac.',
          status: 429,
          retryable: false,
        });
      }
      throw new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message:
          consumed.reason === 'expired_or_missing'
            ? 'Pairing code expired or already used. Generate a new code on your Mac.'
            : `Invalid pairing code (${consumed.attemptsRemaining} attempts remaining).`,
        status: 401,
        retryable: false,
      });
    }

    // Burn all sibling/other active unused pairing codes so a single offer pairs only one device
    burnActivePairingCodes(repo);

    const rawSessionToken = generateOpaqueToken(32);
    const deviceLabel = body.deviceLabel?.trim() || 'Paired Device';
    const expiresAt = Date.now() + SESSION_TTL_MS;

    const session = repo.createSession({
      tokenHash: sha256Hex(rawSessionToken),
      deviceLabel,
      tailscaleLogin: tsCheck.login,
      expiresAt,
    });

    setSessionCookie(c, rawSessionToken, config, Math.floor(SESSION_TTL_MS / 1000));

    logger.info('device_paired', {
      sessionId: session.id,
      kind,
      deviceLabel: session.deviceLabel,
    });

    return c.json({
      ok: true,
      sessionId: session.id,
      deviceLabel: session.deviceLabel,
      expiresAt: session.expiresAt,
    });
  });

  // ---------------------------------------------------------------------------
  // 3. iOS Shortcuts Scoped Webhook (Bearer Token + Layer 1 Tailscale ONLY)
  // ---------------------------------------------------------------------------

  app.post('/api/shortcuts/ask', requireAutomationToken(authDeps, 'shortcuts:ask'), async (c) => {
    const body = await parseJsonBody(c, ShortcutsAskSchema);
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;

    const thread = repo.createThread({
      title: body.title,
      defaultAgents: body.agents,
      defaultMode: body.mode,
      defaultQuality: body.quality,
      // Nobody is watching an automated run, so it must not wait for a plan to be approved.
      planCheck: 'never',
    });

    const omitRouting = body.mode === undefined && body.agents === undefined;
    const result = await engine.startRun({
      threadId: thread.id,
      content: body.prompt,
      selectedAgents: body.agents,
      mode: body.mode,
      quality: body.quality,
      routing: omitRouting ? 'auto' : 'manual',
      idempotencyKey,
    });

    const baseUrl = config.publicUrl
      ? config.publicUrl.replace(/\/+$/, '')
      : resolvePublicBaseUrl(config, getBoundPort?.());

    return c.json(
      {
        threadId: thread.id,
        runId: result.run.id,
        url: `${baseUrl}/t/${encodeURIComponent(thread.id)}`,
      },
      202,
    );
  });

  // ---------------------------------------------------------------------------
  // Protected API Router (All remaining /api/* routes require Dual-Layer Auth)
  // ---------------------------------------------------------------------------

  const authed = requireAuth(authDeps);

  app.post('/api/auth/logout', authed, (c) => {
    const auth = c.get('auth');
    if (auth.sessionId) {
      repo.revokeSession(auth.sessionId);
      streamRegistry.closeSession(auth.sessionId);
    }
    clearSessionCookie(c, config);
    return c.json({ ok: true });
  });

  const handleCreatePairCode = (c: Context<{ Variables: AppVariables }>) => {
    const requestOrigin = c.req.header('origin') ?? null;
    const offer = createPairingOffer(repo, config, {
      boundPort: getBoundPort?.(),
      requestOrigin,
    });
    return c.json(
      {
        qrUrl: offer.qrUrl,
        pin: offer.pin,
        expiresAt: offer.expiresAt,
      },
      201,
    );
  };

  app.post('/api/auth/pair-code', authed, handleCreatePairCode);
  app.post('/api/auth/pair/create', authed, handleCreatePairCode);

  app.get('/api/auth/sessions', authed, (c) => {
    const auth = c.get('auth');
    const active = repo.listActiveSessions();
    const sessions = active.map((s) => ({
      id: s.id,
      deviceLabel: s.deviceLabel,
      tailscaleLogin: s.tailscaleLogin,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
      current: auth.sessionId === s.id,
    }));
    return c.json({ sessions });
  });

  app.delete('/api/auth/sessions/:id', authed, (c) => {
    const id = c.req.param('id');
    const auth = c.get('auth');
    const revoked = repo.revokeSession(id);
    streamRegistry.closeSession(id);
    if (auth.sessionId === id) {
      clearSessionCookie(c, config);
    }
    return c.json({ ok: true, revoked });
  });

  const handleRevokeAllSessions = (c: Context<{ Variables: AppVariables }>) => {
    const revokedCount = repo.revokeAllSessions();
    streamRegistry.closeAll();
    clearSessionCookie(c, config);
    return c.json({ ok: true, revokedCount });
  };

  app.post('/api/auth/sessions/revoke-all', authed, handleRevokeAllSessions);
  app.delete('/api/auth/sessions', authed, handleRevokeAllSessions);

  // ---------------------------------------------------------------------------
  // 4. Scoped Automation Tokens Management
  // ---------------------------------------------------------------------------

  app.get('/api/tokens', authed, (c) => {
    const tokens = repo.listAutomationTokens().map((t) => ({
      id: t.id,
      label: t.label,
      scopes: t.scopes,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      revokedAt: t.revokedAt,
    }));
    return c.json({ tokens });
  });

  app.post('/api/tokens', authed, async (c) => {
    const body = await parseJsonBody(c, CreateTokenSchema);
    const rawToken = generateOpaqueToken(32);
    const created = repo.createAutomationToken({
      label: body.label,
      tokenHash: sha256Hex(rawToken),
      scopes: body.scopes,
    });

    return c.json(
      {
        token: rawToken,
        record: {
          id: created.id,
          label: created.label,
          scopes: created.scopes,
          createdAt: created.createdAt,
          lastUsedAt: created.lastUsedAt,
          revokedAt: created.revokedAt,
        },
      },
      201,
    );
  });

  app.delete('/api/tokens/:id', authed, (c) => {
    const id = c.req.param('id');
    const revoked = repo.revokeAutomationToken(id);
    return c.json({ ok: true, revoked });
  });

  // ---------------------------------------------------------------------------
  // 5. Providers Health & Circuit Breaker Reset
  // ---------------------------------------------------------------------------

  app.get('/api/providers/health', authed, async (c) => {
    const refreshParam = c.req.query('refresh');
    const forceRefresh = refreshParam === '1' || refreshParam === 'true';
    const providers = await adapters.getAllHealth(forceRefresh);
    return c.json({ providers });
  });

  app.post('/api/providers/:id/reset', authed, async (c) => {
    const rawId = c.req.param('id');
    const parsedId = ProviderIdSchema.safeParse(rawId);
    if (!parsedId.success) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: `Unknown provider "${rawId}".`,
        status: 400,
      });
    }
    adapters.resetCircuit(parsedId.data);
    const health = await adapters.getHealth(parsedId.data, true);
    return c.json({ ok: true, health });
  });

  // ---------------------------------------------------------------------------
  // What agents may use. Project folders are added on the Mac only (`npm run projects`),
  // so there is deliberately no route that takes a path.
  // ---------------------------------------------------------------------------

  app.get('/api/access', authed, (c) => c.json(getAccessOverview({ repo, adapters, config })));

  app.put('/api/access/:provider', authed, async (c) => {
    const parsedId = ProviderIdSchema.safeParse(c.req.param('provider'));
    if (!parsedId.success) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Unknown provider.',
        status: 400,
      });
    }
    const patch = await parseJsonBody(c, AccessLimitPatchSchema);
    repo.setAccessLimit(parsedId.data, { ...repo.getAccessLimit(parsedId.data), ...patch });
    return c.json(getAccessOverview({ repo, adapters, config }));
  });

  registerUsageRoutes(app, authed, { repo, adapters });

  // ---------------------------------------------------------------------------
  // 6. Profiles CRUD
  // ---------------------------------------------------------------------------

  app.get('/api/profiles', authed, (c) => {
    const profiles = repo.listProfiles();
    return c.json({ profiles });
  });

  app.post('/api/profiles', authed, async (c) => {
    const body = await parseJsonBody(c, CreateProfileSchema);
    const guarded = applySecretGuardToStoredText(body.contentMd, config.secretGuardMode);
    const profile = repo.createProfile({
      name: body.name,
      kind: body.kind,
      contentMd: guarded.text,
    });
    return c.json({ profile }, 201);
  });

  app.patch('/api/profiles/:id', authed, async (c) => {
    const id = c.req.param('id');
    const existing = repo.getProfile(id);
    if (!existing) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Profile not found.',
        status: 404,
      });
    }

    const body = await parseJsonBody(c, UpdateProfileSchema);
    if (
      existing.kind === 'user_default' &&
      body.contentMd !== undefined &&
      body.contentMd.length > 2000
    ) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'User default profile content must be 2000 characters or fewer.',
        status: 400,
      });
    }

    const guardedBody =
      body.contentMd !== undefined
        ? {
            ...body,
            contentMd: applySecretGuardToStoredText(body.contentMd, config.secretGuardMode).text,
          }
        : body;
    const profile = repo.updateProfile(id, guardedBody);
    return c.json({ profile });
  });

  app.delete('/api/profiles/:id', authed, (c) => {
    const id = c.req.param('id');
    const deleted = repo.deleteProfile(id);
    if (!deleted) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Profile not found.',
        status: 404,
      });
    }
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // 7. Threads CRUD, Brief, Read Cursor & Export
  // ---------------------------------------------------------------------------

  app.get('/api/threads', authed, (c) => {
    const includeArchived = c.req.query('includeArchived') === '1' || c.req.query('includeArchived') === 'true';
    const filter = c.req.query('filter');
    const onlyActiveOrUnread = filter === 'active' || filter === 'unread';

    const threads = repo.listThreadSummaries({
      includeArchived,
      onlyActiveOrUnread,
    });
    return c.json({ threads });
  });

  app.post('/api/threads', authed, async (c) => {
    const body = await parseJsonBody(c, CreateThreadSchema);
    const guardedBrief =
      body.briefMd !== undefined
        ? applySecretGuardToStoredText(body.briefMd, config.secretGuardMode)
        : undefined;
    assertProjectExists(repo, body.workspaceId);
    const thread = repo.createThread({
      ...body,
      ...(guardedBrief ? { briefMd: guardedBrief.text } : {}),
    });
    return c.json({ thread }, 201);
  });

  app.get('/api/threads/:id', authed, (c) => {
    const id = c.req.param('id');
    const thread = repo.getThread(id);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }

    const runs = repo.listRuns(id);
    const rounds: RunRoundRecord[] = [];
    for (const run of runs) {
      rounds.push(...repo.listRounds(run.id));
    }
    const messages = repo.listMessages(id);
    const workItems = repo.listWorkItemsByThread(id);
    const latestSeq = repo.getLatestSeq(id);

    return c.json({
      thread,
      runs,
      rounds,
      messages,
      workItems,
      teamQuestions: repo.listTeamQuestions(id),
      latestSeq,
      planWaiting: engine.getPlanWaiting(id),
    });
  });

  app.patch('/api/threads/:id', authed, async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonBody(c, UpdateThreadSchema);
    assertProjectExists(repo, body.workspaceId);
    const thread = repo.updateThread(id, body);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }

    eventBus.publish({
      threadId: id,
      type: 'thread.updated',
      payload: { thread },
    });

    return c.json({ thread });
  });

  app.delete('/api/threads/:id', authed, async (c) => {
    const id = c.req.param('id');
    const deleted = await engine.deleteThread(id);
    eventBus.disconnectThread(id);
    if (!deleted) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }
    return c.json({ ok: true });
  });

  const handleUpdateBrief = async (c: Context<{ Variables: AppVariables }>) => {
    const id = c.req.param('id');
    if (!id) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Thread ID is required.',
        status: 400,
      });
    }
    const body = await parseJsonBody(c, UpdateBriefSchema);
    const guarded = applySecretGuardToStoredText(body.briefMd, config.secretGuardMode);
    const thread = repo.updateBrief(id, guarded.text);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }

    eventBus.publish({
      threadId: id,
      type: 'brief.updated',
      payload: { threadId: id, briefMd: thread.briefMd },
    });

    return c.json({ thread });
  };

  app.patch('/api/threads/:id/brief', authed, handleUpdateBrief);
  app.put('/api/threads/:id/brief', authed, handleUpdateBrief);

  app.post('/api/threads/:id/read', authed, async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonBody(c, MarkReadSchema);
    const targetSeq = body.lastReadSeq ?? body.seq;
    const thread = repo.markRead(id, targetSeq);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }
    return c.json({ ok: true, thread });
  });

  app.get('/api/threads/:id/export', authed, (c) => {
    const id = c.req.param('id');
    const thread = repo.getThread(id);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }

    const messages = repo.listMessages(id);
    const markdown = formatThreadMarkdownExport(thread, messages);
    const safeSlug =
      thread.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || thread.id;

    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="ai-collab-${safeSlug}.md"`);
    return c.body(markdown);
  });

  // ---------------------------------------------------------------------------
  // 8. Thread-Scoped SSE Event Stream (Last-Event-ID Replay + Heartbeat)
  // ---------------------------------------------------------------------------

  app.get('/api/threads/:id/events', authed, (c) => {
    const threadId = c.req.param('id');
    const thread = repo.getThread(threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }

    const auth = c.get('auth');
    const lastEventIdHeader = c.req.header('last-event-id');
    const afterSeqQuery = c.req.query('afterSeq');

    let afterSeq = 0;
    if (lastEventIdHeader !== undefined && /^\d+$/.test(lastEventIdHeader.trim())) {
      afterSeq = Number.parseInt(lastEventIdHeader.trim(), 10);
    } else if (afterSeqQuery !== undefined && /^\d+$/.test(afterSeqQuery.trim())) {
      afterSeq = Number.parseInt(afterSeqQuery.trim(), 10);
    }

    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async (stream) => {
      let closed = false;
      let resolveClosed: (() => void) | null = null;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });

      const closeStream = (): void => {
        if (closed) return;
        closed = true;
        resolveClosed?.();
      };

      const isSessionStillValid = (): boolean => {
        if (!auth.sessionId) {
          return true;
        }
        try {
          const current = repo.getSession(auth.sessionId);
          return Boolean(
            current && current.revokedAt === null && current.expiresAt > Date.now(),
          );
        } catch {
          return false;
        }
      };

      // Serialize writes so heartbeat frames and event frames never interleave
      let writeQueue: Promise<void> = Promise.resolve();
      const enqueueWrite = (fn: () => Promise<void>): Promise<void> => {
        writeQueue = writeQueue.then(async () => {
          if (closed) return;
          if (!isSessionStillValid()) {
            closeStream();
            return;
          }
          try {
            await fn();
          } catch {
            closeStream();
          }
        });
        return writeQueue;
      };

      // Unsubscribing on abort ONLY detaches SSE — NEVER cancels an active run!
      stream.onAbort(() => {
        closeStream();
      });

      if (!isSessionStillValid()) {
        closeStream();
        return;
      }

      const unregisterStream = streamRegistry.register(auth.sessionId, closeStream);

      const unsubscribe = eventBus.subscribe(
        threadId,
        afterSeq,
        (event) =>
          enqueueWrite(async () => {
            await stream.writeSSE({
              id: String(event.seq),
              event: event.type,
              data: JSON.stringify(event),
            });
          }),
        () => {
          closeStream();
        },
      );

      const heartbeatTimer = setInterval(() => {
        if (closed) return;
        if (!isSessionStillValid()) {
          closeStream();
          return;
        }
        void enqueueWrite(async () => {
          await stream.write(': heartbeat\n\nevent: heartbeat\ndata: {}\n\n');
        });
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === 'function') {
        heartbeatTimer.unref();
      }

      try {
        await closedPromise;
        await writeQueue;
      } finally {
        clearInterval(heartbeatTimer);
        unsubscribe();
        unregisterStream();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 9. Runs & Interactive Controls
  // ---------------------------------------------------------------------------

  app.post('/api/threads/:id/runs', authed, async (c) => {
    const threadId = c.req.param('id');
    const body = await parseJsonBody(c, StartRunSchema);
    const idempotencyKey =
      c.req.header('idempotency-key')?.trim() || body.idempotencyKey?.trim() || null;

    const content = body.content ?? body.prompt ?? '';

    const savedAttachments =
      body.attachments && body.attachments.length > 0
        ? persistAttachmentsToDisk(config.paths.attachmentsDir, body.attachments)
        : [];

    const attachmentRecordsForAdapter: AttachmentRecord[] | undefined =
      savedAttachments.length > 0
        ? savedAttachments.map((a) => ({
            ...a,
            messageId: '',
          }))
        : undefined;

    const result = await engine.startRun({
      threadId,
      content,
      mode: body.mode,
      quality: body.quality,
      selectedAgents: body.selectedAgents,
      councilConfig: body.councilConfig,
      relayConfig: body.relayConfig,
      routing: body.routing,
      idempotencyKey,
      attachments: attachmentRecordsForAdapter,
      parentTurnId: body.parentTurnId,
      forkedFromRunId: body.forkedFromRunId,
    });

    // Persist attachment rows linked to the created user prompt message
    if (!result.deduplicated && result.userMessage && savedAttachments.length > 0) {
      for (const att of savedAttachments) {
        try {
          repo.createAttachment({
            id: att.id,
            messageId: result.userMessage.id,
            filename: att.filename,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
            storagePath: att.storagePath,
          });
        } catch (err) {
          logger.warn('attachment_db_record_failed', {
            attachmentId: att.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return c.json(
      {
        run: result.run,
        promptMessage: result.userMessage,
        userMessage: result.userMessage,
        deduplicated: result.deduplicated,
        notices: result.notices,
      },
      202,
    );
  });

  app.post('/api/runs/:id/stop', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, StopRunSchema);

    if (body?.agentId) {
      const msgs = repo.listMessagesByRun(runId);
      const target = [...msgs]
        .reverse()
        .find((m) => m.agentId === body.agentId && m.status === 'streaming');
      if (target) {
        const cancelled = engine.cancelMessage(runId, target.id);
        return c.json({ ok: true, cancelled, messageId: target.id });
      }
      return c.json({ ok: true, cancelled: false });
    }

    const run = await engine.stopRun(runId, body?.reason);
    return c.json({ ok: true, run });
  });

  app.post('/api/runs/:id/interject', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, InterjectRunSchema);
    const result = await engine.interject(runId, body.content, body.mode);
    return c.json(
      {
        ok: true,
        appliedTo: result.appliedTo,
        message: result.message,
      },
      202,
    );
  });

  app.post('/api/runs/:id/plan', authed, async (c) => {
    const decision = await parseJsonBody(c, PlanDecisionSchema);
    const run = await engine.decidePlan(c.req.param('id'), decision);
    return c.json({ ok: true, run });
  });

  app.post('/api/runs/:id/work-items/:itemId/assign', authed, async (c) => {
    const { owner } = await parseJsonBody(c, AssignWorkSchema);
    const workItem = await engine.assignWorkItem(c.req.param('id'), c.req.param('itemId'), owner);
    return c.json({ ok: true, workItem }, 202);
  });

  app.post('/api/runs/:id/proceed', authed, (c) => {
    const runId = c.req.param('id');
    const result = engine.proceedEarly(runId);
    return c.json(result);
  });

  app.post('/api/runs/:id/round', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, AnotherRoundSchema);
    const run = await engine.runAnotherRound(runId, body?.steerPrompt);
    return c.json({ ok: true, run }, 202);
  });

  app.post('/api/runs/:id/synthesize', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, SynthesizeRunSchema);
    const run = await engine.synthesize(runId, body?.moderator);
    return c.json({ ok: true, run }, 202);
  });

  app.post('/api/runs/:id/escalate', authed, async (c) => {
    const runId = c.req.param('id');
    // Escalate always starts a manual collaborate run. Optional routing/mode fields
    // are validated when present and then ignored so a client cannot override the
    // escalate contract.
    await parseJsonBody(c, EscalateRunSchema);
    const run = await engine.escalateRunToCollaborate(runId);
    return c.json({ ok: true, run }, 202);
  });

  app.post('/api/runs/:id/promote', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, PromoteRunSchema);
    const run = await engine.promoteParallelToCouncil(runId, body?.councilConfig);
    return c.json({ ok: true, run }, 202);
  });

  app.post('/api/runs/:id/add-agent', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, AddAgentSchema);
    const message = await engine.addMissingAgent(runId, body.agentId);
    return c.json({ ok: true, message }, 202);
  });

  app.post('/api/runs/:id/relay-resume', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, RelayResumeSchema);
    const run = await engine.resumeRelay(runId, body.action);
    return c.json({ ok: true, run }, 202);
  });

  app.get('/api/runs/:id/trace', authed, (c) => {
    const runId = c.req.param('id');
    const run = repo.getRun(runId);
    if (!run) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Run not found.',
        status: 404,
      });
    }
    const spans = traceStore.readTrace(runId);
    return c.json({ runId, spans });
  });

  // ---------------------------------------------------------------------------
  // 10. Messages & Decision Cards
  // ---------------------------------------------------------------------------

  app.post('/api/messages/:id/retry', authed, async (c) => {
    const messageId = c.req.param('id');
    const body = await parseJsonBody(c, RetryMessageSchema);
    const forceApiFallback =
      body?.forceApiFallback ?? (body?.transportOverride === 'api' ? true : undefined);
    const message = await engine.retryMessage(messageId, { forceApiFallback });
    return c.json({ ok: true, message }, 202);
  });

  app.post('/api/messages/:id/cancel', authed, (c) => {
    const messageId = c.req.param('id');
    const msg = repo.getMessage(messageId);
    if (!msg) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Message not found.',
        status: 404,
      });
    }
    const cancelled = msg.runId ? engine.cancelMessage(msg.runId, messageId) : false;
    return c.json({ ok: true, cancelled });
  });

  const handleStarMessage = async (c: Context<{ Variables: AppVariables }>) => {
    const messageId = c.req.param('id');
    if (!messageId) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Message ID is required.',
        status: 400,
      });
    }
    const body = await parseJsonBody(c, StarMessageSchema);
    const message = repo.starMessage(messageId, body.starred);
    if (!message) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Message not found.',
        status: 404,
      });
    }
    return c.json({ ok: true, message });
  };

  app.patch('/api/messages/:id/star', authed, handleStarMessage);
  app.post('/api/messages/:id/star', authed, handleStarMessage);

  app.post('/api/decisions/:msgId/resolve', authed, async (c) => {
    const msgId = c.req.param('msgId');
    const body = await parseJsonBody(c, ResolveDecisionSchema);
    const msg = repo.getMessage(msgId);
    if (!msg) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Decision message not found.',
        status: 404,
      });
    }

    const result = await engine.resolveDecision(msg.threadId, msgId, body.optionId);
    return c.json({
      ok: true,
      resolvedOptionId: body.optionId,
      action: result.action,
      message: result.message,
      decisionCard: result.decisionCard,
      ...(result.triggeredRun ? { run: result.triggeredRun } : {}),
      ...(result.briefMd !== undefined ? { briefMd: result.briefMd } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // 11. Web Push Subscriptions
  // ---------------------------------------------------------------------------

  app.get('/api/push/vapid-key', authed, (c) => {
    return c.json({
      publicKey: pushService.getPublicKey(),
      enabled: pushService.isEnabled(),
    });
  });

  app.post('/api/push/subscribe', authed, async (c) => {
    const body = await parseJsonBody(c, PushSubscribeSchema);
    let endpoint: string;
    let p256dh: string;
    let authKey: string;

    if ('subscription' in body) {
      endpoint = body.subscription.endpoint;
      p256dh = body.subscription.keys.p256dh;
      authKey = body.subscription.keys.auth;
    } else if ('keys' in body) {
      endpoint = body.endpoint;
      p256dh = body.keys.p256dh;
      authKey = body.keys.auth;
    } else {
      endpoint = body.endpoint;
      p256dh = body.p256dh;
      authKey = body.auth;
    }

    const endpointCheck = await validatePushEndpointWithDns(endpoint, {
      allowUnresolvableDns: true,
    });
    if (!endpointCheck.ok) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: endpointCheck.reason,
        status: 400,
        retryable: false,
      });
    }

    const auth = c.get('auth');
    const sessionId = auth.sessionId ?? ensureDevSessionForPush(repo);

    const subscription = repo.upsertPushSubscription({
      sessionId,
      endpoint: endpointCheck.normalizedUrl,
      p256dh,
      auth: authKey,
    });

    return c.json({ ok: true, id: subscription.id }, 201);
  });

  const handleUnsubscribePush = async (c: Context<{ Variables: AppVariables }>) => {
    const body = await parseJsonBody(c, PushUnsubscribeSchema);
    const deleted = repo.deletePushSubscriptionByEndpoint(body.endpoint);
    return c.json({ ok: true, deleted });
  };

  app.delete('/api/push/subscribe', authed, handleUnsubscribePush);
  app.post('/api/push/unsubscribe', authed, handleUnsubscribePush);

  app.post('/api/push/test', authed, async (c) => {
    const res = await pushService.sendToAll({
      title: 'AI-Collab',
      body: 'Notifications are active on this device.',
      url: '/',
      threadId: null,
      badge: 0,
      unreadCount: 0,
      tag: 'ai-collab-test',
    });
    return c.json({ ok: true, sent: res.sent, removed: res.removed });
  });

  // ---------------------------------------------------------------------------
  // 12. Static Built PWA Assets & SPA Fallback (`/`, `/t/*`)
  // ---------------------------------------------------------------------------

  app.get('*', (c) => {
    const reqPath = c.req.path;
    if (reqPath.startsWith('/api/')) {
      const env: ApiErrorEnvelope = {
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'API endpoint not found.',
          retryable: false,
        },
      };
      return c.json(env, 404);
    }

    if (!fs.existsSync(publicDir)) {
      return c.text('AI-Collab PWA not built yet. Run `npm run build:web` or `npm run dev`.', 404);
    }

    let canonicalPublicDir: string;
    try {
      canonicalPublicDir = fs.realpathSync(publicDir);
    } catch {
      return c.text('Static assets directory unavailable.', 404);
    }

    // Try exact static file match first (e.g. /assets/*, /icons/*, /sw.js, /manifest.webmanifest)
    const staticFile = resolveSafeStaticFile(canonicalPublicDir, reqPath);
    if (staticFile) {
      const content = fs.readFileSync(staticFile);
      const mimeType = getMimeTypeForStaticFile(staticFile);
      c.header('Content-Type', mimeType);

      if (reqPath === '/sw.js' || reqPath === '/index.html') {
        c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (reqPath.startsWith('/assets/')) {
        c.header('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        c.header('Cache-Control', 'public, max-age=3600');
      }

      applySecurityHeaders(c);
      return c.body(content);
    }

    // Missing hashed/static files must 404. Falling back to index.html would
    // return HTTP 200 text/html under a .js/.css URL; iOS PWAs can cache that
    // response and Safari then refuses to execute it as a module (nosniff).
    const looksLikeStaticFile =
      reqPath.startsWith('/assets/') ||
      reqPath.startsWith('/icons/') ||
      /\.[a-zA-Z0-9]{1,10}$/.test(reqPath);
    if (looksLikeStaticFile) {
      c.header('Cache-Control', 'no-store');
      applySecurityHeaders(c);
      return c.text('Not Found', 404);
    }

    // SPA fallback for `/` and `/t/*` (and other client routes without file extensions)
    const indexFile = resolveSafeStaticFile(canonicalPublicDir, '/index.html');
    if (indexFile) {
      const html = fs.readFileSync(indexFile, 'utf8');
      c.header('Content-Type', 'text/html; charset=utf-8');
      c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      applySecurityHeaders(c);
      return c.body(html);
    }

    return c.text('Not Found', 404);
  });

  return {
    app,
    closeAllStreams: () => streamRegistry.closeAll(),
    streamRegistry,
  };
}
