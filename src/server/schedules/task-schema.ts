import { z } from 'zod';
import type { RunCeiling } from '../../shared/access.js';
import { LIBRARY_LIMITS, LibraryIdSchema } from '../../shared/library.js';
import { isZone, SCHEDULE_LIMITS, type ScheduledTask } from '../../shared/schedules.js';
import { ProviderIdSchema, QualityTierSchema } from '../../shared/types.js';
import { ProofSchema } from '../security/owner-yes.js';
import { line, MAX_USEFUL_MINUTES, MAX_WISHES, StepSchema, TimeRuleSchema, WishSchema } from '../library/item-schema.js';

/** Far more than fits. Whatever is only too long for a task is refused in words. */
const MAX_BODY_CHARS = 100_000;

/** Chosen by the device, so that a request it repeats does not make a second one. */
export const ScheduleIdSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);

const AgentsSchema = z
  .array(ProviderIdSchema)
  .max(10)
  .transform((agents) => [...new Set(agents)]);

const ConnectionsSchema = z
  .array(z.string().min(1).max(64))
  .max(50)
  .optional()
  .transform((ids) => (ids?.length ? [...new Set(ids)].sort() : undefined));

const TaskSchema: z.ZodType<ScheduledTask> = z.object({
  title: line(LIBRARY_LIMITS.title).refine(Boolean, 'Give it a name.'),
  ask: line(LIBRARY_LIMITS.line),
  question: z.string().trim().max(MAX_BODY_CHARS),
  text: z.string().trim().max(MAX_BODY_CHARS),
  steps: z.array(StepSchema).min(1).max(LIBRARY_LIMITS.steps).optional(),
  needs: z.array(WishSchema).max(MAX_WISHES),
  rule: TimeRuleSchema,
  zone: z.string().max(100).refine(isZone, 'Your Mac does not know this time zone. Choose another one.'),
  usefulMinutes: z.number().int().min(SCHEDULE_LIMITS.usefulMinutes).max(MAX_USEFUL_MINUTES),
  tell: z.enum(['always', 'news']),
  remembers: z.number().int().min(0).max(SCHEDULE_LIMITS.remembers),
  who: AgentsSchema,
  prefer: AgentsSchema,
  speed: QualityTierSchema.optional(),
  web: z.boolean(),
  projectId: z.string().max(128).nullable(),
  connections: ConnectionsSchema,
});

/** Changes to files and the names of tools are no part of it: whatever a device says about them does not get through. */
const CeilingSchema: z.ZodType<RunCeiling> = z.partialRecord(
  ProviderIdSchema,
  z
    .object({ web: z.boolean(), files: z.boolean(), connections: ConnectionsSchema })
    .transform((access) => ({ ...access, changes: false })),
);

export const SaveScheduleSchema = z.object({
  task: TaskSchema,
  on: z.boolean(),
  tryIt: z.boolean().optional(),
  ceiling: CeilingSchema.optional(),
  basedOn: z.number().int().optional(),
  from: LibraryIdSchema.optional(),
  /** Of the owner, for a task that uses connections. */
  proof: ProofSchema.optional(),
});

export const DoNowSchema = z.object({
  id: ScheduleIdSchema,
  dueAt: z.number().int().optional(),
  anyway: z.boolean().optional(),
});

export const ChangeWishSchema = z.union([
  z.strictObject({ add: z.string().trim().min(1).max(MAX_BODY_CHARS) }),
  z.strictObject({ remove: z.string().min(1).max(MAX_BODY_CHARS) }),
]);
