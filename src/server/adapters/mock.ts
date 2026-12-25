import { ERROR_CODES } from '../../shared/errors.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  CritiqueVerdict,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
  ProviderId,
  SynthesisVerdict,
  TokenUsage,
} from '../../shared/types.js';

export interface MockFaultOptions {
  delayMs?: number;
  chunkSize?: number;
  failWithCode?: string | null;
  failMessage?: string;
  /** If set alongside `failWithCode`, streams this many characters before failing. */
  failAfterChars?: number;
  resetsAtMs?: number;
  emitThinking?: boolean;
  customResponse?: string | ((req: AdapterTurnRequest) => string) | null;
  ready?: boolean;
  authStatus?: ProviderHealth['authStatus'];
}

export interface MockAdapterOptions extends MockFaultOptions {
  id: ProviderId;
  models?: {
    fast: string;
    deep: string;
  };
  supportsImages?: boolean;
  supportsJsonSchema?: boolean;
}

const DEFAULT_MOCK_MODELS: Record<ProviderId, { fast: string; deep: string }> = {
  antigravity: { fast: 'mock-agy-fast', deep: 'mock-agy-deep' },
  claude: { fast: 'mock-claude-fast', deep: 'mock-claude-deep' },
  grok: { fast: 'mock-grok-fast', deep: 'mock-grok-deep' },
};

const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  grok: 'Grok',
};

const NON_RETRYABLE_ERRORS = new Set<string>([
  ERROR_CODES.CLI_SUBSCRIPTION_CAP,
  ERROR_CODES.CLI_AUTH_EXPIRED,
  ERROR_CODES.CLI_NOT_FOUND,
  ERROR_CODES.API_AUTH_INVALID,
  ERROR_CODES.API_KEY_MISSING,
  ERROR_CODES.API_QUOTA_EXCEEDED,
  ERROR_CODES.SANDBOX_ERROR,
  ERROR_CODES.RUN_ABORTED,
  ERROR_CODES.BUDGET_EXCEEDED,
]);

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function extractTopicSnippet(prompt: string): string {
  const cleaned = prompt
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'the current topic';
  return cleaned.length > 72 ? `${cleaned.slice(0, 69).trim()}...` : cleaned;
}

function extractPeerIds(prompt: string): string[] {
  const matches = [...prompt.matchAll(/<peer_output\b[^>]*\bid="([^"]+)"/g)];
  const ids = matches.map((m) => m[1]).filter((v): v is string => Boolean(v));
  return ids.length > 0 ? ids : ['proposal_A', 'proposal_B'];
}

function detectPromptKind(
  req: AdapterTurnRequest,
): 'json_title' | 'json_summary' | 'json_generic' | 'synthesis' | 'critique' | 'relay' | 'direct' {
  const combined = `${req.systemPrompt}\n${req.prompt}`.toLowerCase();

  if (req.jsonSchema) {
    const props =
      typeof req.jsonSchema.properties === 'object' && req.jsonSchema.properties !== null
        ? (req.jsonSchema.properties as Record<string, unknown>)
        : {};
    if ('title' in props) return 'json_title';
    if ('summary' in props || 'facts' in props || 'decisions' in props || 'open_loops' in props) {
      return 'json_summary';
    }
    return 'json_generic';
  }

  if (
    /\b(generate a (short|concise) (thread )?title|auto-title|respond with json.*title)\b/i.test(
      combined,
    )
  ) {
    return 'json_title';
  }

  if (
    /\b(moderator|final synthesis|synthesis verdict|synthesize the council|decision_card|brief_patch)\b/i.test(
      combined,
    )
  ) {
    return 'synthesis';
  }

  if (
    /<peer_output\b/i.test(req.prompt) ||
    /<your_round1_draft>/i.test(req.prompt) ||
    /\b(cross-critique|round 2|anti-sycophancy|critique verdict)\b/i.test(combined)
  ) {
    return 'critique';
  }

  if (
    /<previous_step\b/i.test(req.prompt) ||
    /\b(relay handoff|relay step|handoff from|previous agent)\b/i.test(combined)
  ) {
    return 'relay';
  }

  return 'direct';
}

function buildJsonSchemaResponse(
  kind: 'json_title' | 'json_summary' | 'json_generic',
  req: AdapterTurnRequest,
): string {
  const topic = extractTopicSnippet(req.prompt);

  if (kind === 'json_title') {
    const shortTitle = topic
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\.+$/, '')
      .slice(0, 48)
      .trim();
    return JSON.stringify({
      title: shortTitle.length >= 3 ? shortTitle : 'Multi-Agent Discussion',
    });
  }

  if (kind === 'json_summary') {
    return JSON.stringify({
      facts: [`Thread focuses on: ${topic}`],
      decisions: ['Keep architecture modular with strict validation and clear fallbacks.'],
      open_loops: ['Confirm rollout timeline and remaining edge cases.'],
      summary: `Facts: Discussed ${topic}. Decisions: Preferred modular incremental plan. Open Loops: Finalize rollout checklist.`,
    });
  }

  const props =
    req.jsonSchema &&
    typeof req.jsonSchema.properties === 'object' &&
    req.jsonSchema.properties !== null
      ? (req.jsonSchema.properties as Record<string, Record<string, unknown>>)
      : {};
  const result: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(props)) {
    const t = def?.type;
    if (t === 'number' || t === 'integer') result[key] = 1;
    else if (t === 'boolean') result[key] = true;
    else if (t === 'array') result[key] = [];
    else if (t === 'object') result[key] = {};
    else result[key] = `mock_${key}`;
  }
  return JSON.stringify(result);
}

function buildDirectResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const topic = extractTopicSnippet(req.prompt);

  if (provider === 'antigravity') {
    return [
      `### Antigravity Systems Perspective`,
      ``,
      `For **${topic}**, I recommend a layered design that isolates failure domains first:`,
      ``,
      `- **Clear contract boundaries:** Keep transport, state persistence, and UI presentation decoupled.`,
      `- **Deterministic recovery:** Persist intermediate milestones so restarts never lose work.`,
      `- **Measurable latency targets:** Stream incremental updates early and validate payloads at the edge.`,
      ``,
      '```ts',
      'export interface PlanCheckpoint {',
      '  stage: "design" | "verify" | "ship";',
      '  verified: boolean;',
      '}',
      '```',
      ``,
      `Starting with the smallest verifiable vertical slice minimizes integration risk.`,
    ].join('\n');
  }

  if (provider === 'claude') {
    return [
      `### Claude Architectural Analysis`,
      ``,
      `Looking at **${topic}**, the key trade-off is simplicity vs. long-term extensibility:`,
      ``,
      `1. **Keep the core synchronous path boring:** Avoid premature distributed abstractions when a single reliable local store suffices.`,
      `2. **Defend trust boundaries explicitly:** Validate inputs at the boundary and fail closed on ambiguous states.`,
      `3. **Document invariants next to code:** Future maintainers benefit most from explicit error taxonomies and recovery paths.`,
      ``,
      `I would ship the lean core first, verify edge cases under load, and leave a clean interface seam for v2.`,
    ].join('\n');
  }

  return [
    `### Grok Pragmatic Stress-Test`,
    ``,
    `Let's pressure-test **${topic}** against real-world failure modes:`,
    ``,
    `- **What breaks first under 5G jitter?** Duplicate requests and mid-stream disconnects — enforce idempotency and sequence replay.`,
    `- **Where does hidden complexity creep in?** Over-engineered abstractions that nobody exercises in tests.`,
    `- **Fastest path to value:** Ship the core workflow with strict timeouts, observable logs, and one-tap recovery.`,
    ``,
    `Bottom line: optimize for fast feedback loops and hard guardrails over theoretical perfection.`,
  ].join('\n');
}

function buildCritiqueResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const peers = extractPeerIds(req.prompt);
  const firstPeer = peers[0] ?? 'proposal_A';
  const secondPeer = peers[1] ?? peers[0] ?? 'proposal_B';

  let verdict: CritiqueVerdict;
  let prose: string[];

  if (provider === 'claude') {
    verdict = {
      stance: 'revised',
      refuted_by: firstPeer,
      ranking: [firstPeer, secondPeer],
      confidence: 0.85,
      top_risk: 'Under-specifying recovery transitions during partial network failures.',
    };
    prose = [
      `### Cross-Critique (Claude)`,
      ``,
      `- **What ${firstPeer} got right:** Strong emphasis on explicit recovery checkpoints and clean boundary contracts.`,
      `- **Gap in ${secondPeer}:** Moves quickly, which is valuable, but leaves edge-case rollback behavior implicit.`,
      `- **Revision:** Adopting ${firstPeer}'s checkpoint invariant while keeping my lean core structure.`,
    ];
  } else if (provider === 'antigravity') {
    verdict = {
      stance: 'merged',
      ranking: [firstPeer, secondPeer],
      confidence: 0.88,
      top_risk: 'Over-scoping v1 before validating the critical path end-to-end.',
    };
    prose = [
      `### Cross-Critique (Antigravity)`,
      ``,
      `- **Synthesis of ${firstPeer} and ${secondPeer}:** Merging the explicit invariant checks with pragmatic operational guardrails covers both correctness and delivery speed.`,
      `- **Maintained core point:** Isolation boundaries and deterministic recovery remain non-negotiable.`,
    ];
  } else {
    verdict = {
      stance: 'kept',
      ranking: [secondPeer, firstPeer],
      confidence: 0.81,
      top_risk: 'Adding layers that increase latency without measurable reliability gains.',
    };
    prose = [
      `### Cross-Critique (Grok)`,
      ``,
      `- **Pushback on ${firstPeer}:** Solid engineering rigor, though some abstractions can wait until usage proves the need.`,
      `- **Maintained stance:** Keeping the execution path lean with hard timeouts and idempotent retries gives the best reliability-to-complexity ratio.`,
    ];
  }

  return [
    ...prose,
    '',
    '```ai-collab-verdict',
    JSON.stringify(verdict, null, 2),
    '```',
  ].join('\n');
}

function buildSynthesisResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const topic = extractTopicSnippet(req.prompt);
  const dissenter: ProviderId = provider === 'grok' ? 'claude' : 'grok';

  const verdict: SynthesisVerdict = {
    consensus: 'majority',
    confidence: 0.87,
    dissent_by: [dissenter],
    dissent_note: `${PROVIDER_DISPLAY_NAMES[dissenter]} favors an even leaner v1 footprint with fewer intermediate abstractions.`,
    open_questions: [
      'Confirm target latency and retry thresholds for production traffic.',
      'Decide which optional v2 extensions stay deferred until after initial validation.',
    ],
    recommended_action:
      'Adopt the modular core with explicit recovery invariants and ship a tightly scoped vertical slice first.',
    needs_another_round: false,
    decision_card: {
      id: `dc-${req.runId.slice(0, 8)}`,
      prompt: 'How would you like to proceed with the council recommendation?',
      options: [
        {
          id: 'adopt-recommended',
          label: 'Adopt Modular Core Plan',
          description: 'Proceed with explicit boundaries, invariants, and incremental rollout.',
          recommended: true,
          action: 'followup',
          promptText: 'Let us adopt the modular core plan and break down the immediate implementation steps.',
        },
        {
          id: 'adopt-lean',
          label: `Adopt ${PROVIDER_DISPLAY_NAMES[dissenter]}'s Leaner Variant`,
          description: 'Trim extra abstractions and optimize purely for speed to first ship.',
          action: 'followup',
          promptText: 'Let us take the leaner variant and list the minimal files needed to ship.',
        },
        {
          id: 'another-round',
          label: '+1 Round',
          description: 'Run one more focused critique round on the dissenting trade-off.',
          action: 'another_round',
        },
      ],
    },
    brief_patch: [
      '## Goal & Constraints',
      `- Deliver a reliable, well-bounded solution for ${topic}.`,
      '',
      '## Locked Decisions',
      '- Use a modular core with explicit validation and deterministic failure recovery.',
      '- Keep v1 tightly scoped with clean seams for future extensions.',
      '',
      '## Open Questions',
      '- Finalize operational timeout and budget thresholds.',
      '',
      '## Working Plan',
      '1. Implement and test the core path.',
      '2. Verify partial-failure and reconnect edge cases.',
      '3. Ship and monitor real-world latency.',
    ].join('\n'),
  };

  return [
    `### Council Synthesis (${PROVIDER_DISPLAY_NAMES[provider]})`,
    ``,
    `#### Points of Agreement`,
    `- All participants agree on **strict boundary validation**, **idempotent retries**, and shipping a verifiable vertical slice for **${topic}**.`,
    `- Isolating failure domains and persisting recovery checkpoints won majority backing after Round 2 critique.`,
    ``,
    `#### Key Tension`,
    `- **${PROVIDER_DISPLAY_NAMES[dissenter]}** cautions against premature layering and prefers trimming optional seams until v2.`,
    ``,
    `#### Recommended Next Step`,
    `Adopt the modular core with explicit recovery invariants, apply the updated Room Brief, and validate the critical path end-to-end.`,
    ``,
    '```ai-collab-verdict',
    JSON.stringify(verdict, null, 2),
    '```',
  ].join('\n');
}

function buildRelayResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const name = PROVIDER_DISPLAY_NAMES[provider];
  const topic = extractTopicSnippet(req.prompt);

  return [
    `### ${name} Relay Contribution`,
    ``,
    `Building on the previous handoff for **${topic}**:`,
    ``,
    `- Refined the prior output for clarity, edge-case coverage, and concrete actionability.`,
    `- Highlighted verification checks so the next step (or final user review) can validate assumptions immediately.`,
    `- Preserved key constraints while tightening the implementation sequence.`,
  ].join('\n');
}

export class MockProviderAdapter implements ProviderAdapter {
  readonly id: ProviderId;
  readonly transport = 'mock' as const;
  readonly capabilities: ProviderCapabilities;

  private faultOpts: MockFaultOptions;

  constructor(opts: MockAdapterOptions) {
    this.id = opts.id;
    const models = opts.models ?? DEFAULT_MOCK_MODELS[opts.id];
    this.capabilities = {
      supportsImages: opts.supportsImages ?? true,
      supportsJsonSchema: opts.supportsJsonSchema ?? true,
      models: {
        fast: models.fast,
        deep: models.deep,
      },
    };
    this.faultOpts = {
      delayMs: opts.delayMs ?? 12,
      chunkSize: opts.chunkSize ?? 28,
      failWithCode: opts.failWithCode ?? null,
      failMessage: opts.failMessage,
      failAfterChars: opts.failAfterChars,
      resetsAtMs: opts.resetsAtMs,
      emitThinking: opts.emitThinking,
      customResponse: opts.customResponse ?? null,
      ready: opts.ready ?? true,
      authStatus: opts.authStatus ?? 'ok',
    };
  }

  /**
   * Updates fault-injection behavior dynamically for integration & E2E tests.
   */
  setFaultOptions(patch: Partial<MockFaultOptions>): void {
    this.faultOpts = { ...this.faultOpts, ...patch };
  }

  /**
   * Resets fault-injection overrides back to healthy deterministic defaults.
   */
  clearFaultOptions(): void {
    this.faultOpts = {
      delayMs: 12,
      chunkSize: 28,
      failWithCode: null,
      customResponse: null,
      ready: true,
      authStatus: 'ok',
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    return {
      provider: this.id,
      enabled: true,
      transport: 'mock',
      ready: this.faultOpts.ready ?? true,
      authStatus: this.faultOpts.authStatus ?? 'ok',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: false,
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
      detail: 'Deterministic mock adapter active.',
    };
  }

  async *streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    const startedAt = Date.now();
    const model =
      req.modelOverride ??
      (req.quality === 'deep' ? this.capabilities.models.deep : this.capabilities.models.fast);
    const delayMs = this.faultOpts.delayMs ?? 12;
    const chunkSize = Math.max(1, this.faultOpts.chunkSize ?? 28);

    if (req.signal.aborted) {
      yield {
        type: 'error',
        code: ERROR_CODES.RUN_ABORTED,
        message: `Mock ${this.id} run aborted before start.`,
        retryable: false,
      };
      return;
    }

    yield {
      type: 'init',
      provider: this.id,
      transport: 'mock',
      model,
    };

    const failCode = this.faultOpts.failWithCode;
    const failAfterChars = this.faultOpts.failAfterChars;

    if (failCode && (failAfterChars === undefined || failAfterChars <= 0)) {
      if (delayMs > 0) {
        const ok = await sleepAbortable(delayMs, req.signal);
        if (!ok) {
          yield {
            type: 'error',
            code: ERROR_CODES.RUN_ABORTED,
            message: `Mock ${this.id} run aborted.`,
            retryable: false,
          };
          return;
        }
      }
      if (failCode === ERROR_CODES.CLI_SUBSCRIPTION_CAP) {
        yield {
          type: 'rate_limit',
          status: 'limited',
          rateLimitType: 'five_hour',
          ...(this.faultOpts.resetsAtMs !== undefined
            ? { resetsAtMs: this.faultOpts.resetsAtMs }
            : {}),
          message: this.faultOpts.failMessage ?? `Mock ${this.id} subscription cap reached.`,
        };
      }
      yield {
        type: 'error',
        code: failCode,
        message: this.faultOpts.failMessage ?? `Mock fault injected: ${failCode}`,
        retryable: !NON_RETRYABLE_ERRORS.has(failCode),
        ...(this.faultOpts.resetsAtMs !== undefined ? { resetsAtMs: this.faultOpts.resetsAtMs } : {}),
      };
      return;
    }

    const shouldEmitThinking = this.faultOpts.emitThinking ?? req.quality === 'deep';
    let thinking = '';
    if (shouldEmitThinking) {
      const thought = `Evaluating prompt context and constraints for ${PROVIDER_DISPLAY_NAMES[this.id]} (${req.quality} tier).`;
      const ok = await sleepAbortable(delayMs, req.signal);
      if (!ok) {
        yield {
          type: 'error',
          code: ERROR_CODES.RUN_ABORTED,
          message: `Mock ${this.id} run aborted.`,
          retryable: false,
        };
        return;
      }
      thinking = thought;
      yield { type: 'thinking_delta', text: thought };
    }

    let responseText: string;
    if (typeof this.faultOpts.customResponse === 'function') {
      responseText = this.faultOpts.customResponse(req);
    } else if (typeof this.faultOpts.customResponse === 'string') {
      responseText = this.faultOpts.customResponse;
    } else {
      const kind = detectPromptKind(req);
      if (kind === 'json_title' || kind === 'json_summary' || kind === 'json_generic') {
        responseText = buildJsonSchemaResponse(kind, req);
      } else if (kind === 'synthesis') {
        responseText = buildSynthesisResponse(this.id, req);
      } else if (kind === 'critique') {
        responseText = buildCritiqueResponse(this.id, req);
      } else if (kind === 'relay') {
        responseText = buildRelayResponse(this.id, req);
      } else {
        responseText = buildDirectResponse(this.id, req);
      }
    }

    let fullText = '';
    let ttftMs: number | undefined;

    for (let offset = 0; offset < responseText.length; offset += chunkSize) {
      if (delayMs > 0) {
        const ok = await sleepAbortable(delayMs, req.signal);
        if (!ok) {
          yield {
            type: 'error',
            code: ERROR_CODES.RUN_ABORTED,
            message: `Mock ${this.id} run aborted.`,
            retryable: false,
          };
          return;
        }
      } else if (req.signal.aborted) {
        yield {
          type: 'error',
          code: ERROR_CODES.RUN_ABORTED,
          message: `Mock ${this.id} run aborted.`,
          retryable: false,
        };
        return;
      }

      const chunk = responseText.slice(offset, offset + chunkSize);
      if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
      fullText += chunk;
      yield { type: 'text_delta', text: chunk };

      if (failCode && failAfterChars !== undefined && fullText.length >= failAfterChars) {
        if (failCode === ERROR_CODES.CLI_SUBSCRIPTION_CAP) {
          yield {
            type: 'rate_limit',
            status: 'limited',
            rateLimitType: 'five_hour',
            ...(this.faultOpts.resetsAtMs !== undefined
              ? { resetsAtMs: this.faultOpts.resetsAtMs }
              : {}),
            message: this.faultOpts.failMessage ?? `Mock ${this.id} subscription cap reached.`,
          };
        }
        yield {
          type: 'error',
          code: failCode,
          message: this.faultOpts.failMessage ?? `Mock mid-stream fault: ${failCode}`,
          retryable: !NON_RETRYABLE_ERRORS.has(failCode),
          ...(this.faultOpts.resetsAtMs !== undefined
            ? { resetsAtMs: this.faultOpts.resetsAtMs }
            : {}),
        };
        return;
      }
    }

    const inputTokens = Math.max(16, Math.ceil((req.systemPrompt.length + req.prompt.length) / 4));
    const outputTokens = Math.max(8, Math.ceil(fullText.length / 4));
    const usage: TokenUsage = {
      inputTokens,
      outputTokens,
      cachedTokens: 0,
      costUsd: 0,
    };

    yield { type: 'usage', usage };
    yield {
      type: 'done',
      fullText,
      thinking,
      durationMs: Date.now() - startedAt,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      usage,
    };
  }
}
