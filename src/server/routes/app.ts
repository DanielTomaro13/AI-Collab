import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { AccessLimitPatchSchema } from '../../shared/access.js';
import { TOOL_LIMITS } from '../../shared/connections.js';
import { AppError, ERROR_CODES, type ApiErrorEnvelope } from '../../shared/errors.js';
import { LibraryChoiceSchema, MessageSkillsSchema, viewChosen } from '../../shared/library.js';
import { ShownCompaniesSchema, type ProvidersAnswer } from '../../shared/linked.js';
import { runForDevices } from '../../shared/run-extras.js';
import { MACHINE_LIMITS } from '../../shared/machines.js';
import { ThreadTeamSchema } from '../../shared/saved-teams.js';
import { isTextFile, MessageAttachmentsSchema, TEXT_FILE_MIME } from '../../shared/text-files.js';
import {
  CouncilConfigSchema,
  MAX_AGENTS_PER_RUN,
  PlanCheckSchema,
  PlanDecisionSchema,
  ProviderIdSchema,
  QualityTierSchema,
  RelayStepConfigSchema,
  RunModeSchema,
  RoutingPolicySchema,
  isBuiltIn,
  type CouncilConfig,
  type ProviderId,
  type RelayStepConfig,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { AssignWorkSchema } from '../../shared/workload.js';
import { assertMayChangeFiles, assertProjectExists, getAccessOverview } from '../access.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import { attachmentInfo, removeAttachmentFiles, saveAttachments } from '../attachments.js';
import { NO_CHANGES } from '../changes/none.js';
import type { ChangeService } from '../changes/types.js';
import type { AppConfig } from '../config.js';
import { isDiskFull } from '../db/backup.js';
import { readChosenTexts, writeChosenTexts } from '../db/chosen-texts.js';
import { RunConflictError, type Repository } from '../db/repo.js';
import { changeChoice, textsForMessage } from '../library/choose.js';
import { NO_LIBRARY, type Library } from '../library/index.js';
import { assertCalled, assertLinked } from '../linked/check.js';
import type { Logger } from '../logger.js';
import { assertNoMachine, needsMac, notTogether } from '../machines/apart.js';
import { NO_MACHINES, type Machines } from '../machines/types.js';
import { MemoryStore } from '../memory/store.js';
import type { TraceStore } from '../observability/trace.js';
import { fileTextLimit } from '../orchestrator/attached-files.js';
import type { ThreadEventBus } from '../orchestrator/event-bus.js';
import type { OrchestrationEngine } from '../orchestrator/engine.js';
import { agentsWithoutTheFour } from '../orchestrator/router.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';
import { NO_SCHEDULES, type Schedules } from '../schedules/index.js';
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
  readSessionCookie,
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
import { WaitingMessages } from '../waiting-messages.js';
import {
  apiBodyLimitMiddleware,
  applySecurityHeaders,
  csrfAndOriginMiddleware,
  funnelFailSafeMiddleware,
  hostAllowlistMiddleware,
  privateByDefault,
  securityHeadersMiddleware,
} from '../security/middleware.js';
import { NO_WORKFLOWS, type WorkflowRunner } from '../workflows/index.js';
import { registerAgainRoutes } from './again.js';
import { registerChangeRoutes } from './changes.js';
import { compressJson } from './compress.js';
import { registerConnectionRoutes } from './connections.js';
import { registerExportRoutes } from './export.js';
import { registerLibraryRoutes } from './library.js';
import { lookAt, registerLinkedRoutes } from './linked.js';
import { ProjectChoiceSchema, registerProjectRoutes } from './machine-project.js';
import { registerMachineRoutes } from './machines.js';
import { registerMemoryRoutes } from './memory.js';
import { registerScheduleRoutes } from './schedules.js';
import { registerSearchRoutes } from './search.js';
import { guardJobs, registerSavedTeamRoutes } from './saved-teams.js';
import { registerStaticRoutes } from './static.js';
import { registerUsageRoutes } from './usage.js';
import { registerWaitingRoutes } from './waiting.js';
import { registerWorkflowRoutes } from './workflows.js';
import { registerWorkloadRoutes } from './workload.js';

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
  changes?: ChangeService;
  traceStore: TraceStore;
  pushService: WebPushService;
  logger: Logger;
  cliToken?: string | null;
  getBoundPort?: () => number | undefined;
  publicDir?: string;
  pairingRateLimiter?: PairingRateLimiter;
  streamRegistry?: SessionStreamRegistry;
  sseHeartbeatIntervalMs?: number;
  library?: Library;
  workflows?: WorkflowRunner;
  schedules?: Schedules;
  machines?: Machines;
}

export interface CreateAppResult {
  app: Hono<{ Variables: AppVariables }>;
  closeAllStreams: () => number;
  streamRegistry: SessionStreamRegistry;
  waiting: WaitingMessages;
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
  /** `updatedAt` of the version that was changed. When another device was faster, nothing is written over. */
  basedOn: z.number().int().optional(),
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
  changeFiles: z.boolean().optional(),
  planCheck: PlanCheckSchema.optional(),
  team: ThreadTeamSchema.nullable().optional(),
  /** Ids of connections that are on from the first message. */
  connections: z.array(z.string().min(1).max(64)).max(TOOL_LIMITS.connections).optional(),
  /** Its workspace is on from the first message, and a copy of a project goes in with that. */
  machine: z.strictObject({ knowsYou: z.boolean().optional(), project: ProjectChoiceSchema.optional() }).optional(),
  ...LibraryChoiceSchema.shape,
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
  changeFiles: z.boolean().optional(),
  planCheck: PlanCheckSchema.optional(),
  team: ThreadTeamSchema.nullable().optional(),
  ...LibraryChoiceSchema.shape,
});

/** Who was chosen to write the final answer. */
const moderatorIn = (config?: Partial<CouncilConfig>): ProviderId | null =>
  !config?.moderator || config.moderator === 'auto' ? null : config.moderator;

/** Of a conversation without a team. What a team names was looked at when the team was saved. */
function assertChoiceLinked(
  adapters: AdapterRegistryLike,
  { team, defaultAgents = [], relayConfig = [], councilConfig }: {
    team?: unknown;
    defaultAgents?: ProviderId[];
    relayConfig?: RelayStepConfig[];
    councilConfig?: Partial<CouncilConfig>;
  },
): void {
  if (team) return;
  assertLinked(adapters, [...defaultAgents, ...relayConfig.map((step) => step.agentId), moderatorIn(councilConfig)]);
}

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
    attachments: MessageAttachmentsSchema.optional(),
    skills: MessageSkillsSchema.optional(),
    parentTurnId: z.string().min(1).max(128).nullable().optional(),
    forkedFromRunId: z.string().min(1).max(128).nullable().optional(),
    shownCompanies: ShownCompaniesSchema.optional(),
    /** Ids of files that were given for the workspace. */
    givenFiles: z.array(z.string().min(1).max(64)).max(MACHINE_LIMITS.filesInMessage).optional(),
  })
  .refine(
    (v) =>
      ((v.content ?? v.prompt ?? '').trim().length > 0) ||
      Boolean(v.attachments?.length || v.givenFiles?.length),
    { message: 'Prompt content or at least one attachment is required.' },
  );

const StopRunSchema = z
  .object({
    agentId: ProviderIdSchema.optional(),
    /** One of several things that agent is writing; otherwise the one it started last. */
    messageId: z.string().min(1).max(64).optional(),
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

function assertProfileExists(repo: Repository, profileId: string | null | undefined): void {
  if (!profileId || repo.getProfile(profileId)) return;
  throw new AppError({
    code: ERROR_CODES.VALIDATION_ERROR,
    message: 'This profile no longer exists. Choose another one.',
    status: 400,
  });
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
  const changes = deps.changes ?? NO_CHANGES;
  const library = deps.library ?? NO_LIBRARY;
  const workflows = deps.workflows ?? NO_WORKFLOWS;
  const schedules = deps.schedules ?? NO_SCHEDULES;
  const machines = deps.machines ?? NO_MACHINES;

  const pairingRateLimiter = deps.pairingRateLimiter ?? new PairingRateLimiter();
  const streamRegistry = deps.streamRegistry ?? new SessionStreamRegistry();
  const heartbeatIntervalMs = deps.sseHeartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;
  const publicDir = deps.publicDir ?? path.resolve(process.cwd(), 'dist', 'public');
  const waiting = new WaitingMessages({
    config,
    repo,
    engine,
    adapters,
    eventBus,
    logger,
    notifyNotSent: (threadId) => pushService.tell(threadId, 'Your message was not sent. Tap to see why.'),
    library,
    isBusy: (threadId) => workflows.isBusy(threadId),
  });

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
  app.use('/api/*', compressJson());
  app.use('/api/*', privateByDefault());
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
        message: isDiskFull(err)
          ? 'The disk of your Mac is full. Free some space, then try again.'
          : 'Internal server error.',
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

    // The owner took this device's access away, so what the app stored on it goes as well.
    if (authRes.reason === 'revoked_session') {
      c.header('Clear-Site-Data', '"cache", "storage"');
    }

    return c.json({
      authenticated: false,
      accessEnded:
        authRes.reason === 'revoked_session'
          ? 'revoked'
          : authRes.reason === 'expired_session'
            ? 'expired'
            : null,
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

    // A device whose time was up still has its old cookie. One that was signed out is never taken for the same.
    const oldCookie = readSessionCookie(c, config);
    const before = oldCookie ? repo.getSessionByTokenHash(sha256Hex(oldCookie)) : undefined;
    if (before && before.revokedAt === null && before.tailscaleLogin === session.tailscaleLogin) {
      schedules.signedInAgain(before.id, { sessionId: session.id, label: session.deviceLabel });
    }
    setSessionCookie(c, rawSessionToken, config);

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

    const thread = repo.createThread({
      title: body.title,
      defaultAgents: body.agents ?? (await agentsWithoutTheFour(adapters)),
      defaultMode: body.mode,
      defaultQuality: body.quality,
      // Nobody is watching an automated run, so it must not wait for a plan to be approved.
      planCheck: 'never',
    });

    const omitRouting = body.mode === undefined && body.agents === undefined;
    const result = await engine
      .startRun({
        threadId: thread.id,
        content: body.prompt,
        selectedAgents: body.agents,
        mode: body.mode,
        quality: body.quality,
        routing: omitRouting ? 'auto' : 'manual',
      })
      .catch((err: unknown) => {
        // The caller only sees an error, so no empty conversation may stay behind.
        repo.deleteThread(thread.id);
        throw err;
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
      // Scheduled tasks that pause when it is signed out
      tasks: schedules.countOf(s.id) || undefined,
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
    const linkedNow = async () => {
      if (forceRefresh) await adapters.getLinkedHealth(true);
      return adapters.linkedAnswer();
    };
    const [providers, linked] = await Promise.all([adapters.getAllHealth(forceRefresh), linkedNow()]);
    return c.json({ providers, ...(linked ? { linked } : {}) } satisfies ProvidersAnswer);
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
    assertLinked(adapters, [parsedId.data]);
    adapters.resetCircuit(parsedId.data);
    // Apart from `health`, which older apps read.
    if (!isBuiltIn(parsedId.data)) return c.json({ ok: true, linked: await lookAt(adapters, parsedId.data) });
    const health = await adapters.getHealth(parsedId.data, true);
    return c.json({ ok: true, health });
  });

  // ---------------------------------------------------------------------------
  // What agents may use. Project folders are added and opened for changes on the Mac only
  // (`npm run projects`), so there is deliberately no route that takes a path or opens a folder.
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
    assertLinked(adapters, [parsedId.data]);
    if (patch.web && !isBuiltIn(parsedId.data)) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: `${agentName(parsedId.data)} cannot search the web.`,
        status: 422,
      });
    }
    repo.setAccessLimit(parsedId.data, { ...repo.getAccessLimit(parsedId.data), ...patch });
    return c.json(getAccessOverview({ repo, adapters, config }));
  });

  registerLinkedRoutes(app, authed, { repo, adapters });
  registerUsageRoutes(app, authed, { repo, adapters });
  registerWorkloadRoutes(app, authed, { repo, adapters });
  const savedTeams = registerSavedTeamRoutes(app, authed, { repo, config, adapters });
  registerSearchRoutes(app, authed, { db: repo.db });
  registerAgainRoutes(app, authed, { config, repo, engine, machines });
  registerWaitingRoutes(app, authed, waiting);
  const parts = {
    config,
    repo,
    adapters,
    library,
    workflows,
    schedules,
    memory: new MemoryStore(repo.db),
    machines,
    getBoundPort: () => getBoundPort?.(),
    publish: eventBus.publish.bind(eventBus),
  };
  registerLibraryRoutes(app, authed, parts);
  registerWorkflowRoutes(app, authed, parts);
  const connections = registerConnectionRoutes(app, authed, parts);
  registerScheduleRoutes(app, authed, parts, connections);
  registerMemoryRoutes(app, authed, {
    ...parts,
    toldOfWorkspace: (threadId, agent) => (engine.machineHere(threadId)?.agents.includes(agent) ? machines.told(threadId) : ''),
  });
  registerMachineRoutes(app, authed, parts);
  const projects = registerProjectRoutes(app, authed, { ...parts, changes });
  registerChangeRoutes(app, authed, { changes, repo });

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

    const { basedOn, ...body } = await parseJsonBody(c, UpdateProfileSchema);
    // Sent again after its answer got lost, it is not a change of another device.
    const isThere = (['name', 'contentMd'] as const).every((key) => body[key] === undefined || body[key] === existing[key]);
    if (basedOn !== undefined && basedOn !== existing.updatedAt && !isThere) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'This was changed on another device a moment ago. Save again to keep yours, or cancel to keep the other one.',
        status: 409,
      });
    }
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
      onlyArchived: filter === 'archived',
      onlyActiveOrUnread,
    });
    return c.json({ threads });
  });

  app.post('/api/threads', authed, async (c) => {
    const body = guardJobs(await parseJsonBody(c, CreateThreadSchema), config.secretGuardMode);
    assertChoiceLinked(adapters, body);
    const guardedBrief =
      body.briefMd !== undefined
        ? applySecretGuardToStoredText(body.briefMd, config.secretGuardMode)
        : undefined;
    assertProjectExists(repo, body.workspaceId);
    assertMayChangeFiles({ repo, changes }, body);
    assertProfileExists(repo, body.profileId);
    if (body.machine) {
      if (body.workspaceId || body.connections?.length) throw notTogether();
      if (!machines.overview().setup?.isOn) throw needsMac();
    }
    const chosen = changeChoice(library, null, body);
    const switchOn = connections.forNewThread(body.connections ?? [], c.get('auth'));
    const defaultAgents = body.defaultAgents ?? (await agentsWithoutTheFour(adapters));
    const { project, ...machine } = body.machine ?? {};
    const putIn = project && projects.forNewThread(project, c.get('auth'));
    const thread = repo.createThread({ ...body, defaultAgents, ...(guardedBrief ? { briefMd: guardedBrief.text } : {}) });
    if (body.team) savedTeams.choose(thread.id, (thread.team = body.team));
    if (chosen) writeChosenTexts(repo.db, thread.id, chosen);
    if (body.connections?.length) {
      switchOn(thread.id);
      thread.connections = repo.getThread(thread.id)?.connections;
    }
    if (body.machine) thread.machine = machines.switchOn(thread.id, machine);
    try {
      await putIn?.(thread.id);
    } catch (error) {
      // Otherwise the first question would be asked without the project, and nobody would have said so.
      await engine.deleteThread(thread.id);
      throw error;
    }
    return c.json({ thread, ...(chosen ? { library: viewChosen(chosen) } : {}) }, 201);
  });

  /** What of the library, of workflows and of a scheduled task belongs to a conversation. */
  const extrasOf = (id: string) => ({
    library: viewChosen(readChosenTexts(repo.db, id)),
    workflows: workflows.view(id),
    task: schedules.ofThread(id),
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

    // All of them: a message whose run is missing loses its place in the conversation.
    const runs = repo.listRuns(id, -1).map(runForDevices);
    const rounds = repo.listRoundsByThread(id);
    const messages = repo.listMessages(id);
    const workItems = repo.listWorkItemsByThread(id);
    const latestSeq = repo.getLatestSeq(id);
    const stages = engine.stagesOf(id);

    return c.json({
      thread,
      runs,
      rounds,
      messages,
      workItems,
      attachments: repo.listAttachmentsByThread(id).map(attachmentInfo),
      teamQuestions: repo.listTeamQuestions(id),
      changeSets: changes.list(id),
      latestSeq,
      planWaiting: engine.getPlanWaiting(id),
      waiting: waiting.view(id),
      ...(Object.keys(stages).length > 0 ? { stages } : {}),
      // Only where there ever was one, so that nothing else changes.
      ...(thread.machine ? { machine: machines.newsOf(id), givenFiles: machines.givenIn(id) } : {}),
      ...extrasOf(id),
    });
  });

  /** After `workflow.updated` and `schedule.updated`, without loading every message again. */
  app.get('/api/threads/:id/extras', authed, (c) => {
    const { id } = c.req.param();
    if (!repo.getThread(id)) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'Thread not found', status: 404 });
    }
    return c.json(extrasOf(id));
  });

  app.patch('/api/threads/:id', authed, async (c) => {
    const id = c.req.param('id');
    const body = guardJobs(await parseJsonBody(c, UpdateThreadSchema), config.secretGuardMode);
    assertChoiceLinked(adapters, body);
    assertProjectExists(repo, body.workspaceId);
    const before = repo.getThread(id);
    assertMayChangeFiles({ repo, changes }, body, before);
    if (before && (body.workspaceId || body.changeFiles)) assertNoMachine(repo.db, before);
    assertProfileExists(repo, body.profileId);
    const chosen = changeChoice(library, readChosenTexts(repo.db, id), body);
    if (body.team !== undefined) savedTeams.choose(id, body.team);
    if (chosen) writeChosenTexts(repo.db, id, chosen);
    const thread = repo.updateThread(id, body);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Thread not found.',
        status: 404,
      });
    }
    if (body.title) engine.titles.keep(id);

    const changed = { thread, ...(chosen ? { library: viewChosen(chosen) } : {}) };
    eventBus.publish({
      threadId: id,
      type: 'thread.updated',
      payload: changed,
    });

    return c.json(changed);
  });

  app.delete('/api/threads/:id', authed, async (c) => {
    const id = c.req.param('id');
    const files = repo.listAttachmentsByThread(id).map((a) => a.storagePath);
    const deleted = await engine.deleteThread(id);
    eventBus.disconnectThread(id);
    if (deleted) removeAttachmentFiles(files);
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

  registerExportRoutes(app, authed, { repo, machines });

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

    c.header('X-Accel-Buffering', 'no');

    const response = streamSSE(c, async (stream) => {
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
    // Set last, because streamSSE() writes its own value.
    response.headers.set('Cache-Control', 'no-cache, no-transform');
    return response;
  });

  // ---------------------------------------------------------------------------
  // 9. Runs & Interactive Controls
  // ---------------------------------------------------------------------------

  app.post('/api/threads/:id/runs', authed, async (c) => {
    const threadId = c.req.param('id');
    const body = guardJobs(await parseJsonBody(c, StartRunSchema), config.secretGuardMode);
    if (!repo.getThread(threadId)?.team) assertLinked(adapters, [moderatorIn(body.councilConfig)], 'Nobody was asked.');
    const idempotencyKey =
      c.req.header('idempotency-key')?.trim() || body.idempotencyKey?.trim() || null;

    const content = body.content ?? body.prompt ?? '';
    const texts = body.skills?.length
      ? textsForMessage(library, readChosenTexts(repo.db, threadId), body.skills)
      : undefined;

    const { attachments, notices } = saveAttachments(config.paths.attachmentsDir, body.attachments ?? [], {
      secretGuardMode: config.secretGuardMode,
      maxTextBytes: fileTextLimit(config.contextBudgetTokens),
    });
    const discardFiles = () => removeAttachmentFiles(attachments.map((a) => a.storagePath));

    const result = await engine
      .startRun({
        threadId,
        content,
        mode: body.mode,
        quality: body.quality,
        selectedAgents: body.selectedAgents,
        councilConfig: body.councilConfig,
        relayConfig: body.relayConfig,
        routing: body.routing,
        idempotencyKey,
        ...(attachments.length > 0 ? { attachments, attachmentNotices: notices } : {}),
        parentTurnId: body.parentTurnId,
        forkedFromRunId: body.forkedFromRunId,
        shownCompanies: body.shownCompanies,
        ...(body.givenFiles?.length ? { givenFiles: body.givenFiles } : {}),
        ...(texts ? { extras: { texts } } : {}),
        typed: true,
      })
      .catch((err: unknown) => {
        discardFiles();
        throw err;
      });
    // The earlier request already saved the same files.
    if (result.deduplicated) discardFiles();

    return c.json(
      {
        run: runForDevices(result.run),
        promptMessage: result.userMessage,
        userMessage: result.userMessage,
        deduplicated: result.deduplicated,
        notices: result.notices,
      },
      202,
    );
  });

  app.get('/api/attachments/:id', authed, async (c) => {
    const attachment = repo.getAttachment(c.req.param('id'));
    const bytes = attachment
      ? await fs.readFile(attachment.storagePath).catch(() => null)
      : null;
    if (!attachment || !bytes) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'This picture or file is no longer there.',
        status: 404,
      });
    }
    c.header('Content-Type', isTextFile(attachment) ? `${TEXT_FILE_MIME}; charset=utf-8` : attachment.mimeType);
    c.header('Cache-Control', 'private, no-store');
    return c.body(new Uint8Array(bytes));
  });

  app.post('/api/runs/:id/stop', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, StopRunSchema);

    if (body?.agentId) {
      const msgs = repo.listMessagesByRun(runId);
      const target = [...msgs]
        .reverse()
        .find(
          (m) =>
            m.agentId === body.agentId &&
            m.status === 'streaming' &&
            (!body.messageId || m.id === body.messageId),
        );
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

  app.post('/api/runs/:id/plan/hold', authed, (c) => {
    engine.holdPlan(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/api/runs/:id/work-items/:itemId/assign', authed, async (c) => {
    const { owner } = await parseJsonBody(c, AssignWorkSchema);
    assertCalled(adapters, [owner], 'Nothing was changed.');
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
    if (body?.moderator) assertCalled(adapters, [body.moderator]);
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
    assertLinked(adapters, [moderatorIn(body?.councilConfig)], 'Nobody was asked.');
    const run = await engine.promoteParallelToCouncil(runId, body?.councilConfig);
    return c.json({ ok: true, run }, 202);
  });

  app.post('/api/runs/:id/add-agent', authed, async (c) => {
    const runId = c.req.param('id');
    const body = await parseJsonBody(c, AddAgentSchema);
    assertCalled(adapters, [body.agentId]);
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
    const { agentId } = repo.getMessage(messageId) ?? {};
    if (agentId) assertCalled(adapters, [agentId]);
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
      ...(result.briefMd !== undefined
        ? { briefMd: result.briefMd, previousBriefMd: result.previousBriefMd }
        : {}),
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

  registerStaticRoutes(app, publicDir);

  return {
    app,
    closeAllStreams: () => streamRegistry.closeAll(),
    streamRegistry,
    waiting,
  };
}
