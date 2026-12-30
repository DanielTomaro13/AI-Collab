import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '../../shared/errors.js';
import { goneHealth, type LinkedSpeed } from '../../shared/linked.js';
import { describeNotReady } from '../../shared/readiness.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  AttachmentRecord,
  LinkedId,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
  QualityTier,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { DbClient } from '../db/client.js';
import { askWith, LINKED_LIMITS, nothingLearned, problemEvent, type LinkedLimits, type Turn } from './asking.js';
import type { Picture } from './body.js';
import { answerFor, roomFor } from './fit.js';
import { openLink } from './link.js';
import { Meter } from './money.js';
import { LinkedStore } from './store.js';
import type { OpenLink } from './types.js';

const STALL_MS = 2 * 60_000;
const WALL_MS = 15 * 60_000;

export interface LinkedAdapterDeps {
  db: DbClient;
  dataDir: string;
  contextBudgetTokens: number;
  /** Read each time, because the owner may change the row while the app runs. */
  health(id: LinkedId): ProviderHealth;
  /** Told whether the computer of this AI answered. */
  onSeen?(id: LinkedId, isThere: boolean): void;
  limits?: Partial<LinkedLimits>;
}

/** Asks one linked AI. Without `deps` nothing is linked here, and nothing is ever sent. */
export class LinkedAdapter implements ProviderAdapter {
  readonly transport = 'linked';
  private readonly learned = nothingLearned();

  constructor(
    readonly id: LinkedId,
    private readonly deps?: LinkedAdapterDeps,
  ) {}

  get capabilities(): ProviderCapabilities {
    return this.health().capabilities;
  }

  async healthCheck(): Promise<ProviderHealth> {
    return this.health();
  }

  private health(): ProviderHealth {
    return this.deps?.health(this.id) ?? goneHealth(this.id);
  }

  async *streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    const { deps, id, learned } = this;
    const link = deps ? openLink(deps, id) : { why: 'gone' as const };
    if (!deps || 'why' in link) {
      const why = 'why' in link ? link.why : 'gone';
      yield problemEvent(
        ERROR_CODES.AI_NOT_LINKED,
        why === 'off' ? `${describeNotReady({ agent: id, why })}.` : `${agentName(id)} is not linked here.`,
      );
      return;
    }
    const { ai, permit } = link;
    yield { type: 'init', provider: id, transport: this.transport, model: ai.settings.models[req.quality] };
    const pictures = await readPictures(req.attachments ?? []);
    if (!pictures) {
      yield problemEvent(ERROR_CODES.VALIDATION_ERROR, 'A picture could not be read.');
      return;
    }
    const limits = { ...LINKED_LIMITS, ...deps.limits };
    const wallMs = req.wallTimeoutMs ?? WALL_MS;
    const most = answerFor(ai, req.quality);
    yield* askWith({
      link,
      quality: req.quality,
      texts: req,
      pictures,
      room: roomFor(ai, req.quality, deps.contextBudgetTokens),
      answerTokens: Math.min(most, req.maxOutputTokens ?? most),
      ...(req.shorter ? { shorter: (room) => req.shorter!(room) } : {}),
      needsWhole: req.jsonSchema !== undefined,
      meter: new Meter(ai, req.quality, req.maxBudgetUsd),
      limits,
      stallMs: req.stallTimeoutMs ?? STALL_MS,
      wallMs: ai.place === 'company' ? wallMs : Math.max(wallMs, limits.answerMs),
      signal: req.signal,
      mayNotGoOn: () => {
        const now = openLink(deps, id);
        if (!('why' in now) && now.permit.address === permit.address) return null;
        const what = 'why' in now && now.why === 'off' ? 'switched off' : 'changed or removed';
        return problemEvent(ERROR_CODES.ACCESS_LOWERED, `${agentName(id)} was ${what}, so its answer stops here.`);
      },
      learned,
      onSeen: (isThere) => deps.onSeen?.(id, isThere),
      onCounted: (factor) => new LinkedStore(deps.db).learnFactor(id, factor),
    });
  }
}

/** Null when one of them is not there any more. */
async function readPictures(attachments: readonly AttachmentRecord[]): Promise<Picture[] | null> {
  try {
    return await Promise.all(
      attachments.map(async ({ mimeType, storagePath }) => ({ mimeType, base64: (await fs.readFile(storagePath)).toString('base64') })),
    );
  } catch {
    return null;
  }
}

export interface TryStep {
  /** `writing`: the first of its words are there. */
  step: 'loading' | 'reading' | 'writing' | 'answered' | 'failed';
  /** For the owner, when it failed. */
  words?: string;
  /** What the page adds to the money of the day. Only the last step has it. */
  costUsd?: number;
  /** Tokens in a second. */
  speed?: LinkedSpeed;
}

/** Tokens in a second that a computer can have. By any other number nobody can say how long an answer takes. */
const isSpeed = (tokens: number): boolean => tokens > 0.01 && tokens < 1_000_000;
/** A model that thinks uses up some of it first. At home the owner waits for each of them. */
const TRY_TOKENS = { atHome: 300, company: 1_000 } as const;
const SEA =
  'The sea is calm today. Small boats leave the harbour in the morning and come back with the evening light. On the wall ' +
  'an old man mends a net, and two children count the birds on the roof of the market. The baker carries bread to the ' +
  'inn, where the table by the window is always free. In the afternoon the wind turns, the flags on the pier point to ' +
  'the hills, and somebody closes the shutters of the school. Nobody is in a hurry. The lamp of the lighthouse is lit ' +
  'long before it gets dark, and the ferry waits for the last guests. ';

/**
 * At home about 500 tokens, so that their number says how fast it reads. They begin differently each time, because a
 * server does not read again what it still remembers.
 */
const tryTexts = (atHome: boolean): Turn['texts'] => ({
  systemPrompt: '',
  prompt: atHome
    ? `Letter ${randomUUID().slice(0, 8)}.\n\n${SEA.repeat(4)}\n\nSay in two sentences what this letter is about.`
    : 'Answer with the one word: ready',
});

/**
 * The test before an AI is switched on: one short question to each of its models, with the link that it is given. So an
 * AI that is still off and a new key can be tested. It writes nothing to the database.
 */
export async function* tryOut(
  link: OpenLink,
  deps: { contextBudgetTokens: number; limits?: Partial<LinkedLimits> },
  signal: AbortSignal,
): AsyncGenerator<TryStep, void, void> {
  const { ai } = link;
  const { fast, deep } = ai.settings.models;
  const atHome = ai.place !== 'company';
  const learned = nothingLearned();
  let costUsd = 0;
  let speed: LinkedSpeed | undefined;
  for (const quality of (fast === deep ? ['fast'] : ['fast', 'deep']) satisfies QualityTier[] as QualityTier[]) {
    const meter = new Meter(ai, quality);
    const events = askWith({
      link,
      quality,
      texts: tryTexts(atHome),
      pictures: [],
      room: roomFor(ai, quality, deps.contextBudgetTokens),
      answerTokens: Math.min(TRY_TOKENS[atHome ? 'atHome' : 'company'], answerFor(ai, quality)),
      meter,
      limits: { ...LINKED_LIMITS, ...deps.limits },
      stallMs: STALL_MS,
      wallMs: WALL_MS,
      signal,
      learned,
      onTimed: ({ read, readMs, written, writeMs }) => {
        const [reads, writes] = [(read / readMs) * 1_000, (written / writeMs) * 1_000];
        if (isSpeed(reads) && isSpeed(writes)) speed ??= { reads, writes };
      },
    });
    let hasWritten = false;
    let failed: string | null = null;
    for await (const event of events) {
      if (event.type === 'stage') yield { step: event.stage };
      if (event.type === 'text_delta' || event.type === 'thinking_delta') {
        if (!hasWritten) yield { step: 'writing' };
        hasWritten = true;
      }
      // A model that thinks for long uses up the little room of this test. It answers all the same.
      if (event.type === 'error' && !(hasWritten && event.code === ERROR_CODES.MODEL_NO_ANSWER)) failed = event.message;
    }
    costUsd += meter.costUsd;
    if (failed !== null) {
      yield { step: 'failed', words: quality === 'deep' ? `With the model for Deep: ${failed}` : failed, costUsd };
      return;
    }
  }
  yield { step: 'answered', costUsd, ...(speed ? { speed } : {}) };
}
