import { ERROR_CODES } from '../../shared/errors.js';
import { AGREEMENT_HEADING } from '../../shared/final-answer.js';
import { agentName } from '../../shared/wording.js';
import {
  isBuiltIn,
  type AdapterEvent,
  type AdapterTurnRequest,
  type BuiltInId,
  type CritiqueVerdict,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderHealth,
  type ProviderId,
  type SynthesisVerdict,
  type TeamPlan,
  type TokenUsage,
} from '../../shared/types.js';
import type { UsageWindow } from '../../shared/usage.js';
import { REMEMBER_TAG } from '../memory/block.js';
import { buildChangeBlocks, currentRequest, isSecondTry, planFiles, reviewFiles, withoutProjectText } from './mock-changes.js';
import { useWishedTools } from './mock-tools.js';
import { workInWorkspace } from './mock-workspace.js';
import { usageLabel } from './usage-readings.js';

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
  /** Share used, 0 to 1, per limit. Reported with every answer; an empty object reports nothing. */
  planUsage?: Record<string, number>;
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

const DEFAULT_MOCK_MODELS: Record<BuiltInId, { fast: string; deep: string }> = {
  antigravity: { fast: 'mock-agy-fast', deep: 'mock-agy-deep' },
  claude: { fast: 'mock-claude-fast', deep: 'mock-claude-deep' },
  grok: { fast: 'mock-grok-fast', deep: 'mock-grok-deep' },
  codex: { fast: 'mock-codex-fast', deep: 'mock-codex-deep' },
};

const DEFAULT_PLAN_USAGE: Record<BuiltInId, Record<string, number>> = {
  antigravity: { five_hour: 0.18, seven_day: 0.35 },
  claude: { five_hour: 0.42, seven_day: 0.61 },
  grok: { seven_day: 0.27 },
  codex: { five_hour: 0.55, seven_day: 0.3 },
};

/** Limits end on fixed marks, so that repeated answers report the same window. */
function nextResetMs(key: string, now = Date.now()): number {
  const lengthMs = (key.startsWith('five_hour') ? 5 : 7 * 24) * 60 * 60 * 1000;
  return (Math.floor(now / lengthMs) + 1) * lengthMs;
}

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
  const cleaned = withoutProjectText(prompt)
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'the current topic';
  return cleaned.length > 72 ? `${cleaned.slice(0, 69).trim()}...` : cleaned;
}

function extractPeerIds(prompt: string): string[] {
  const matches = [...prompt.matchAll(/<peer_output\b[^>]*\bid="([^"]+)"/g)];
  const ids = matches
    .map((m) => m[1] ?? '')
    .filter((id) => id && !/_critique_round\d+$/.test(id));
  return ids.length > 0 ? ids : ['proposal_A', 'proposal_B'];
}

function detectPromptKind(
  req: AdapterTurnRequest,
):
  | 'json_title'
  | 'json_summary'
  | 'json_route'
  | 'json_generic'
  | 'team_plan'
  | 'team_subtask'
  | 'team_answer'
  | 'team_review'
  | 'team_revision'
  | 'team_converge'
  | 'synthesis'
  | 'critique'
  | 'relay'
  | 'direct' {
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
    if ('outcome' in props && 'taskClass' in props) return 'json_route';
    return 'json_generic';
  }

  if (/\brouting classifier\b/i.test(combined) || /<router_prompt\b/i.test(req.prompt)) {
    return 'json_route';
  }
  if (/\blead coordinator of a collaborative\b/i.test(combined) || /```ai-collab-plan\b/i.test(combined)) {
    return 'team_plan';
  }
  if (/\banswer questions from teammates\b/i.test(combined)) return 'team_answer';
  if (/<your_subtask\b/i.test(req.prompt) || /\bspecialist on a collaborative team\b/i.test(combined)) {
    return req.prompt.toLowerCase().includes('revision round') ? 'team_revision' : 'team_subtask';
  }
  if (/\bcross-reviewing attributed teammate\b/i.test(combined) || /```ai-collab-review\b/i.test(combined)) {
    return 'team_review';
  }
  if (/\blead synthesizing a collaborative team run\b/i.test(combined)) {
    return 'team_converge';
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

function extractRouterUserText(prompt: string): string {
  const fenced = prompt.match(/<router_prompt\b[^>]*>([\s\S]*?)<\/router_prompt>/i);
  return (fenced?.[1] ?? prompt).trim();
}

function buildRouterJsonResponse(req: AdapterTurnRequest): string {
  const userText = extractRouterUserText(req.prompt);
  const lower = userText.toLowerCase();

  if (/\brouter_invalid_json\b/i.test(userText)) {
    return 'this is not json';
  }

  if (/\brouter_fenced_json\b/i.test(userText)) {
    return [
      'Here is the classification.',
      '```json',
      JSON.stringify({
        outcome: 'team',
        agents: ['antigravity', 'claude', 'grok'],
        resolvedMode: 'collaborate',
        quality: 'fast',
        taskClass: 'other',
        confidence: 0.84,
        reason: 'Mock fenced team classification',
      }),
      '```',
    ].join('\n');
  }

  if (/\brouter_multi_fence\b/i.test(userText)) {
    return [
      'Example only:',
      '```json',
      JSON.stringify({
        outcome: 'single',
        provider: 'grok',
        agents: ['grok'],
        resolvedMode: 'parallel',
        quality: 'fast',
        taskClass: 'chat',
        confidence: 0.2,
        reason: 'Decoy fence',
      }),
      '```',
      'Actual decision:',
      '```json',
      JSON.stringify({
        outcome: 'team',
        agents: ['antigravity', 'claude'],
        resolvedMode: 'collaborate',
        quality: 'fast',
        taskClass: 'other',
        confidence: 0.88,
        reason: 'Mock last-fence team classification',
      }),
      '```',
    ].join('\n');
  }

  if (/\brouter_force_team\b/i.test(userText) || /\b(work together|architecture|design and implement)\b/i.test(lower)) {
    return JSON.stringify({
      outcome: 'team',
      agents: ['antigravity', 'claude', 'grok'],
      resolvedMode: /\b(debate|council)\b/i.test(lower) ? 'council' : 'collaborate',
      quality: 'fast',
      taskClass: 'coding',
      confidence: 0.81,
      reason: 'Mock team classification',
    });
  }

  if (/\brouter_force_single\b/i.test(userText) || /\b(quick answer|hello|what is)\b/i.test(lower)) {
    return JSON.stringify({
      outcome: 'single',
      provider: 'claude',
      agents: ['claude'],
      resolvedMode: 'parallel',
      quality: 'fast',
      taskClass: 'chat',
      confidence: 0.9,
      reason: 'Mock single classification',
    });
  }

  return JSON.stringify({
    outcome: 'single',
    provider: req.provider === 'grok' ? 'claude' : req.provider,
    agents: [req.provider === 'grok' ? 'claude' : req.provider],
    resolvedMode: 'parallel',
    quality: 'fast',
    taskClass: 'other',
    confidence: 0.7,
    reason: 'Mock default classification',
  });
}

/** Whether the request of this very turn, and not an older one, has words like these. */
function requestSays(req: AdapterTurnRequest, words: RegExp): boolean {
  const current = /<current_prompt\b[^>]*>([\s\S]*?)<\/current_prompt>/.exec(req.prompt)?.[1];
  return words.test(current ?? req.prompt);
}

function buildTeamPlanResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const topic = extractTopicSnippet(req.prompt);
  if (/\bcollab_invalid_plan\b/i.test(req.prompt)) {
    return `### Plan\n\nWe will split **${topic}** across the team without a valid trailer.`;
  }

  if (/\bcollab_json_fence_plan\b/i.test(req.prompt)) {
    const plan = {
      goal: `Produce a unified answer for ${topic}.`,
      execution: 'team',
      needsRevisionRound: false,
      successCriteria: ['Cover architecture and review'],
      subtasks: [
        {
          id: 's1',
          title: 'Architecture',
          owner: 'claude',
          role: 'Architect',
          instructions: 'Design the module boundaries and invariants.',
          dependsOn: [],
        },
        {
          id: 's2',
          title: 'Risk review',
          owner: 'grok',
          role: 'Critic',
          instructions: 'Identify failure modes and operational risks.',
          dependsOn: [],
        },
      ],
      sharedArtifactOutline: ['Architecture', 'Risk review'],
    };
    return [
      'Plan follows.',
      '```json',
      JSON.stringify(plan, null, 2),
      '```',
    ].join('\n');
  }

  if (/\bcollab_solo_plan\b/i.test(req.prompt)) {
    const plan = {
      goal: `Answer ${topic} with a single specialist.`,
      execution: 'solo',
      soloAgent: 'claude',
      needsRevisionRound: false,
      successCriteria: ['Deliver one coherent answer'],
      subtasks: [],
      sharedArtifactOutline: ['Final answer'],
    };
    return [`### Collaborative Plan`, ``, `This request can be handled by one specialist.`, ``, '```ai-collab-plan', JSON.stringify(plan, null, 2), '```'].join('\n');
  }

  // A team with ChatGPT gets one part for each member, any other team the first three.
  const team = /Participants: \[([^\]]*)\]/.exec(req.systemPrompt)?.[1]?.split(', ') ?? [];
  const plan = {
    goal: `Produce a unified answer for ${topic}.`,
    execution: 'team',
    needsRevisionRound: /\bcollab_critical_gap\b/i.test(req.prompt),
    successCriteria: ['Cover architecture, implementation, and review'],
    subtasks: planFiles(req, [
      {
        id: 's1',
        title: 'Architecture',
        owner: 'claude',
        role: 'Architect',
        instructions: 'Design the module boundaries and invariants.',
        dependsOn: [],
      },
      {
        id: 's2',
        title: 'Implementation sketch',
        owner: 'antigravity',
        role: 'Implementer',
        instructions: 'Sketch the implementation sequence and data contracts.',
        dependsOn: [],
      },
      {
        id: 's3',
        title: 'Risk review',
        owner: 'grok',
        role: 'Critic',
        instructions: 'Identify failure modes and operational risks.',
        dependsOn: [],
      },
      {
        id: 's4',
        title: 'Test plan',
        owner: 'codex',
        role: 'Tester',
        instructions: 'List the checks that show that the result works.',
        dependsOn: [],
      },
    ].filter((part) => (team.includes('codex') ? team.includes(part.owner) : part.owner !== 'codex')) as TeamPlan['subtasks']),
    sharedArtifactOutline: ['Architecture', 'Implementation sketch', 'Risk review'],
    // "Ask me if something is unclear" tries out a plan that waits for answers.
    ...(req.systemPrompt.includes('"questions"') && requestSays(req, /\bask me\b/i)
      ? {
          questions: [
            {
              id: 'q1',
              question: 'Who is this for?',
              assumption: 'It is for a small team that uses it every day.',
            },
            { id: 'q2', question: 'When does it have to be ready?', assumption: 'There is no fixed date.' },
          ],
        }
      : {}),
  };

  return [
    `### Collaborative Plan (${agentName(provider)})`,
    ``,
    `Split **${topic}** into architecture, implementation, and risk review.`,
    ``,
    '```ai-collab-plan',
    JSON.stringify(plan, null, 2),
    '```',
  ].join('\n');
}

/** "Ask each other" tries out the questions between teammates: Claude and Grok ask one each. */
function buildTeamNotes(provider: ProviderId, req: AdapterTurnRequest): string[] {
  const [to] = /You can ask: ([\w, ]+)\./.exec(req.systemPrompt)?.[1]?.split(', ') ?? [];
  if (!to || !requestSays(req, /\b(?:ask|question) each other\b/i)) return [];
  const asks = provider === 'claude' || provider === 'grok';
  const notes = {
    decisions: [`${agentName(provider)} keeps every step small enough to undo.`],
    assumptions: ['Everything runs on one machine.'],
    ...(asks ? { question: { to, question: 'Which part of yours has to be ready first?' } } : {}),
  };
  return ['', '```ai-collab-notes', JSON.stringify(notes, null, 2), '```'];
}

function buildTeamAnswerResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const ids = [...req.prompt.matchAll(/^(q\d) \(/gm)].map((m) => m[1]);
  return ids
    .map((id) => `${id}: The plan of ${agentName(provider)} comes first, the rest can follow.`)
    .join('\n');
}

function buildTeamSubtaskResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const topic = extractTopicSnippet(req.prompt);
  return [
    `### ${agentName(provider)} subtask`,
    ``,
    `Completed the assigned specialist slice for **${topic}**.`,
    `- Scope stayed inside \`<your_subtask>\`.`,
    `- Left teammate-owned sections untouched.`,
    ...buildTeamNotes(provider, req),
  ].join('\n');
}

function buildTeamReviewResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const critical = /\bcollab_critical_gap\b/i.test(req.prompt);
  const review = {
    criticalGap: critical,
    gaps: critical ? ['Missing rollback path in the implementation sketch.'] : [],
    patchedSections: [
      {
        section: 'Risk review',
        patch: `${agentName(provider)}: add an explicit rollback checkpoint before rollout.`,
      },
    ],
    ...reviewFiles(req),
    confidence: 0.84,
  };
  return [
    `### Cross-review (${agentName(provider)})`,
    ``,
    critical
      ? 'Found a critical gap: rollback behavior is unspecified.'
      : 'No critical gaps; proposed a small rollback clarification.',
    ``,
    '```ai-collab-review',
    JSON.stringify(review, null, 2),
    '```',
  ].join('\n');
}

function buildTeamConvergeResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const topic = extractTopicSnippet(req.prompt);
  const verdict = {
    consensus: 'majority',
    confidence: 0.86,
    dissent_by: [] as ProviderId[],
    recommended_action: 'Ship the modular slice with the rollback checkpoint.',
    needs_another_round: false,
    decision_card: {
      id: `dc-${req.runId.slice(0, 8)}`,
      prompt: 'Adopt the converged collaborative plan?',
      options: [
        {
          id: 'adopt',
          label: 'Adopt converged plan',
          recommended: true,
          action: 'followup',
          promptText: 'Adopt the converged collaborative plan.',
        },
        {
          id: 'revise',
          label: 'Ask for a tighter revision',
          action: 'followup',
          promptText: 'Tighten the converged plan around remaining risks.',
        },
      ],
    },
  };
  return [
    `### Converged Deliverable (${agentName(provider)})`,
    ``,
    `Unified answer for **${topic}** using the shared artifact and review patches.`,
    ``,
    `## What each agent contributed`,
    `- **Claude:** architecture and invariants`,
    `- **Antigravity:** implementation sketch`,
    `- **Grok:** risk review`,
    ``,
    '```ai-collab-verdict',
    JSON.stringify(verdict, null, 2),
    '```',
  ].join('\n');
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
    `### ${agentName(provider)} Pragmatic Stress-Test`,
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
      `### Cross-Critique (${agentName(provider)})`,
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
  const question = /<current_prompt\b[^>]*>([\s\S]*?)<\/current_prompt>/.exec(req.prompt)?.[1] ?? '';
  const topic = extractTopicSnippet(question);
  const dissenter: ProviderId = provider === 'grok' ? 'claude' : 'grok';

  const verdict: SynthesisVerdict = {
    consensus: 'majority',
    confidence: 0.87,
    dissent_by: [dissenter],
    dissent_note: `${agentName(dissenter)} favors an even leaner v1 footprint with fewer intermediate abstractions.`,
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
          label: `Adopt ${agentName(dissenter)}'s Leaner Variant`,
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
    `### Plan for ${topic}`,
    ``,
    `1. Build a modular core that checks its input at every boundary.`,
    `2. Make retries safe to repeat, and save a checkpoint after each step.`,
    `3. Ship one small slice that works from end to end, and measure it.`,
    ``,
    `## ${AGREEMENT_HEADING}`,
    `- **Agreed:** strict checks at the boundaries, safe retries, and a small first slice.`,
    `- **Open:** ${agentName(dissenter)} would leave out the optional parts until v2.`,
    ``,
    '```ai-collab-verdict',
    JSON.stringify(verdict, null, 2),
    '```',
  ].join('\n');
}

function buildRelayResponse(provider: ProviderId, req: AdapterTurnRequest): string {
  const name = agentName(provider);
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

/** "Please remember that I use euros." in a question is worth remembering, when the app asks for such sentences. */
function pointAtSentence(req: AdapterTurnRequest): string {
  if (!req.systemPrompt.includes(REMEMBER_TAG)) return '';
  const words = /[^.!?\n]*\bremember\b[^.!?\n]*[.!?]?/i.exec(currentRequest(req.prompt))?.[0].trim();
  return words ? `\`\`\`${REMEMBER_TAG}\n${JSON.stringify({ words })}\n\`\`\`` : '';
}

export class MockProviderAdapter implements ProviderAdapter {
  readonly id: ProviderId;
  readonly transport = 'mock' as const;
  readonly capabilities: ProviderCapabilities;

  private faultOpts: MockFaultOptions;

  constructor(opts: MockAdapterOptions) {
    this.id = opts.id;
    const models = opts.models ?? DEFAULT_MOCK_MODELS[isBuiltIn(opts.id) ? opts.id : 'claude'];
    this.capabilities = {
      supportsImages: opts.supportsImages ?? true,
      supportsJsonSchema: opts.supportsJsonSchema ?? true,
      access: { web: true, files: true, changes: true },
      connections: 'yes',
      machine: 'yes',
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
      planUsage: opts.planUsage,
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

  private planUsage(): Array<[key: string, utilization: number, resetsAtMs: number]> {
    const usage = this.faultOpts.planUsage ?? (isBuiltIn(this.id) ? DEFAULT_PLAN_USAGE[this.id] : {});
    return Object.entries(usage).map(([key, utilization]) => [key, utilization, nextResetMs(key)]);
  }

  async readUsage(): Promise<UsageWindow[]> {
    return this.planUsage().map(([key, utilization, resetsAtMs]) => ({
      key,
      label: usageLabel(key),
      utilization,
      resetsAtMs,
      updatedAt: Date.now(),
    }));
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

    if (/\brouter_timeout\b/i.test(req.prompt)) {
      const ok = await sleepAbortable(Math.max(delayMs, 2500), req.signal);
      if (!ok) {
        yield {
          type: 'error',
          code: ERROR_CODES.RUN_ABORTED,
          message: `Mock ${this.id} router classification aborted.`,
          retryable: false,
        };
        return;
      }
    }

    if (req.access?.projectDir) {
      yield { type: 'activity', activity: { kind: 'read_file', detail: 'README.md', outcome: 'used' } };
    }
    if (req.access?.web) {
      yield {
        type: 'activity',
        activity: { kind: 'web_search', detail: 'mock search', outcome: 'used' },
      };
      yield {
        type: 'citation',
        citation: { url: `https://example.com/${this.id}`, title: `Mock source for ${this.id}` },
      };
    }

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
      const thought = `Evaluating prompt context and constraints for ${agentName(this.id)} (${req.quality} tier).`;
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
    let pointsAt = '';
    let mayWork = false;
    if (typeof this.faultOpts.customResponse === 'function') {
      responseText = this.faultOpts.customResponse(req);
    } else if (typeof this.faultOpts.customResponse === 'string') {
      responseText = this.faultOpts.customResponse;
    } else {
      const kind = detectPromptKind({ ...req, prompt: withoutProjectText(req.prompt) });
      if (kind === 'json_route') {
        responseText = buildRouterJsonResponse(req);
      } else if (kind === 'json_title' || kind === 'json_summary' || kind === 'json_generic') {
        responseText = buildJsonSchemaResponse(kind, req);
      } else if (kind === 'team_plan') {
        responseText = buildTeamPlanResponse(this.id, req);
      } else if (kind === 'team_subtask' || kind === 'team_revision') {
        responseText = buildTeamSubtaskResponse(this.id, req);
      } else if (kind === 'team_answer') {
        responseText = buildTeamAnswerResponse(this.id, req);
      } else if (kind === 'team_review') {
        responseText = buildTeamReviewResponse(this.id, req);
      } else if (kind === 'team_converge') {
        responseText = buildTeamConvergeResponse(this.id, req);
      } else if (kind === 'synthesis') {
        responseText = buildSynthesisResponse(this.id, req);
      } else if (kind === 'critique') {
        responseText = buildCritiqueResponse(this.id, req);
      } else if (kind === 'relay') {
        responseText = buildRelayResponse(this.id, req);
      } else {
        responseText = buildDirectResponse(this.id, req);
      }
      if (kind === 'team_subtask' || kind === 'team_revision' || kind === 'direct') {
        const blocks = buildChangeBlocks(this.id, req);
        if (blocks) responseText = isSecondTry(req) ? blocks : `${responseText}\n\n${blocks}`;
      }
      pointsAt = pointAtSentence(req);
      mayWork = kind === 'direct' || kind === 'relay';
    }

    try {
      if (mayWork) responseText = (await workInWorkspace(req)) ?? responseText;
      responseText = [responseText, ...(await useWishedTools(req)), ...(pointsAt ? [pointsAt] : [])].join('\n\n');
    } catch (error) {
      const isStopped = req.signal.aborted;
      yield {
        type: 'error',
        code: isStopped ? ERROR_CODES.RUN_ABORTED : ERROR_CODES.CLI_EXIT_NONZERO,
        message: `Mock ${this.id} ${isStopped ? 'run aborted' : `could not use its tools: ${String(error)}`}.`,
        retryable: false,
      };
      return;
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

    for (const [rateLimitType, utilization, resetsAtMs] of this.planUsage()) {
      yield { type: 'rate_limit', status: 'allowed', rateLimitType, utilization, resetsAtMs };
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
