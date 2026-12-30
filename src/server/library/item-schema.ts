import { z } from 'zod';
import { LIBRARY_LIMITS, LibraryIdSchema, type LibraryItem, type LibraryKind, type Wish } from '../../shared/library.js';
import { SCHEDULE_LIMITS, type TimeRule } from '../../shared/schedules.js';
import { ProviderIdSchema, QualityTierSchema } from '../../shared/types.js';
import { workflowProblem, type Who, type WorkflowStep } from '../../shared/workflows.js';

export const LIBRARY_KINDS = ['role', 'workflow', 'schedule', 'skill'] as const satisfies readonly LibraryKind[];

const MAX_AGENTS_PER_STEP = 4;
export const MAX_WISHES = 10;
const MAX_FILES = 50;
export const MAX_USEFUL_MINUTES = 31 * 24 * 60;

/** Marks that nobody sees. */
const HIDDEN_MARKS = /[\p{Cc}\p{Cs}]/gu;
/** Marks that turn the text after them around, also the words of the app. */
const TURNING_MARKS = /[\u202a-\u202e\u2066-\u2069]/g;
const ANYTHING_TO_SEE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** One line: a line break in a name or a question would only break the screens. */
export const line = (max: number) =>
  z
    .string()
    .transform((text) => text.replace(TURNING_MARKS, '').replace(HIDDEN_MARKS, ' ').replace(/\s+/g, ' ').trim())
    .transform((text) => (ANYTHING_TO_SEE.test(text) ? text : ''))
    .pipe(z.string().max(max));

export const WishSchema = z
  .string()
  .max(100)
  .regex(/^(web|folder|connection:\S+)$/)
  .transform((wish) => wish as Wish);

const StepNumberSchema = z.number().int().min(1).max(LIBRARY_LIMITS.steps);

const WhoSchema: z.ZodType<Who> = z.union([
  z.literal('any'),
  ProviderIdSchema,
  z.strictObject({ not: z.array(StepNumberSchema).min(1).max(LIBRARY_LIMITS.steps) }),
  z.strictObject({ same: StepNumberSchema }),
]);

export const StepSchema: z.ZodType<WorkflowStep> = z.object({
  title: line(LIBRARY_LIMITS.title).pipe(z.string().min(1)),
  agents: z.union([z.literal('all'), z.number().int().min(1).max(MAX_AGENTS_PER_STEP)]),
  who: WhoSchema,
  reads: z.union([z.literal('conversation'), z.array(StepNumberSchema).min(1).max(LIBRARY_LIMITS.steps)]),
  text: z.string().trim().min(1),
  role: LibraryIdSchema.optional(),
});

const at = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const TimeRuleSchema: z.ZodType<TimeRule> = z.discriminatedUnion('every', [
  z.object({ every: z.literal('day'), at }),
  z.object({ every: z.literal('week'), at, days: z.array(z.number().int().min(1).max(7)).min(1).max(7) }),
  z.object({ every: z.literal('month'), at, day: z.union([z.literal('last'), z.number().int().min(1).max(28)]) }),
  z.object({ every: z.literal('once'), at, date: z.iso.date() }),
]);

/**
 * A thing of the library, whether it comes with the app or from the owner. How long its words may be
 * depends on where they come from, so the store looks at that.
 */
export const LibraryItemSchema: z.ZodType<LibraryItem> = z
  .object({
    kind: z.enum(LIBRARY_KINDS),
    id: LibraryIdSchema,
    title: line(LIBRARY_LIMITS.title).pipe(z.string().min(1)),
    card: line(LIBRARY_LIMITS.line).default(''),
    description: z.string().trim().max(LIBRARY_LIMITS.description).default(''),
    ask: line(LIBRARY_LIMITS.line).default(''),
    example: z.string().trim().max(LIBRARY_LIMITS.example).default(''),
    sample: z.string().trim().max(LIBRARY_LIMITS.imported).default(''),
    needs: z.array(WishSchema).max(MAX_WISHES).default([]),
    helps: z.array(WishSchema).max(MAX_WISHES).default([]),
    prefer: z.array(ProviderIdSchema).max(MAX_WISHES).default([]),
    speed: QualityTierSchema.optional(),
    group: z.literal('code').optional().catch(undefined),
    text: z.string().trim().default(''),
    files: z.array(z.object({ path: line(200), text: z.string() })).max(MAX_FILES).optional(),
    skills: z.array(LibraryIdSchema).max(LIBRARY_LIMITS.skills).optional(),
    steps: z.array(StepSchema).min(1).max(LIBRARY_LIMITS.steps).optional(),
    minAgents: z.number().int().min(1).max(MAX_AGENTS_PER_STEP).optional(),
    schedule: z
      .object({
        rule: TimeRuleSchema,
        usefulMinutes: z.number().int().min(1).max(MAX_USEFUL_MINUTES),
        tell: z.enum(['always', 'news']),
        remembers: z.number().int().min(0).max(SCHEDULE_LIMITS.remembers),
        workflowId: LibraryIdSchema.optional(),
      })
      .optional(),
  })
  .superRefine((item, ctx) => {
    const problem = itemProblem(item);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** What is missing, in words for the owner. */
function itemProblem({ kind, text, steps, schedule }: Pick<LibraryItem, 'kind' | 'text' | 'steps' | 'schedule'>): string | null {
  if (kind === 'workflow') return steps ? workflowProblem(steps) : 'A workflow needs at least one step.';
  if (kind === 'schedule' && !schedule) return 'A scheduled task needs a time.';
  return text || schedule?.workflowId ? null : 'Say in a line or two what it should do.';
}
