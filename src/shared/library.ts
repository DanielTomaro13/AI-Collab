import { z } from 'zod';
import type { WorkflowStep } from './workflows.js';
import type { TimeRule } from './schedules.js';
import type { ProviderId, QualityTier } from './types.js';

export type LibraryKind = 'role' | 'workflow' | 'schedule' | 'skill';

/** Something a thing in the library works better with. It never switches anything on. */
export type Wish = 'web' | 'folder' | `connection:${string}`;

export interface LibraryItem {
  kind: LibraryKind;
  id: string;
  title: string;
  /** One sentence for the card. */
  card: string;
  description: string;
  /** What it asks the user: the grey text in the message box. */
  ask: string;
  example: string;
  /** A result to look at. It is never sent. */
  sample: string;
  needs: Wish[];
  helps: Wish[];
  prefer: ProviderId[];
  speed?: QualityTier;
  /** The words of a role, a skill or a scheduled task. Empty for a workflow. */
  text: string;
  /** Skills only. */
  files?: { path: string; text: string }[];
  /** Ids. A role brings these along. A workflow offers one of them when fewer than `minAgents` can answer. */
  skills?: string[];
  steps?: WorkflowStep[];
  /** Workflows only, 1 to 4. Missing: one is enough. */
  minAgents?: number;
  schedule?: {
    rule: TimeRule;
    usefulMinutes: number;
    tell: 'always' | 'news';
    remembers: number;
    workflowId?: string;
  };
}

export interface LibraryEntry {
  item: LibraryItem;
  from: 'app' | 'own';
  /** The user changed the words of one of ours. */
  changed: boolean;
  /** Ours has changed since the user changed theirs. */
  newerOriginal: boolean;
  /** "Your two lines". */
  note: string;
  source?: { link: string; commit?: string; leftOut: string[] };
  lastUsedAt: number | null;
  updatedAt: number | null;
}

/** Words that go into the system prompt of a turn. A note of the user is already part of `text`. */
export interface TurnText {
  kind: 'role' | 'skill' | 'step';
  /** Its place in the library, when it comes from there. */
  id?: string;
  name: string;
  /** One sentence, for whoever only prepares or checks the answer. */
  short: string;
  text: string;
  /** Only for this agent of the run. */
  only?: ProviderId;
}

type LibraryText = TurnText & { id: string };

/** Copies of what is chosen in a conversation, as they are stored with it. */
export interface ChosenTexts {
  role?: LibraryText;
  skills?: LibraryText[];
}

/** What the screens show of it. */
export interface ChosenView {
  role: { id: string; name: string } | null;
  skills: { id: string; name: string }[];
}

export const LIBRARY_LIMITS = {
  /** Characters of an own role or skill. */
  own: 4_000,
  note: 500,
  /** Characters of an imported skill with its files. */
  imported: 20_000,
  step: 3_000,
  /** Characters of all texts of one turn. */
  together: 24_000,
  /** Own things of each kind. */
  items: 100,
  /** Skills for one message or one conversation. */
  skills: 2,
} as const;

export const LibraryIdSchema = z.string().min(1).max(128);

/** Skills for one message only, by their ids. */
export const MessageSkillsSchema = z.array(LibraryIdSchema).max(LIBRARY_LIMITS.skills);

/** What a device says about the role and the skills that stay on in a conversation. */
export const LibraryChoiceSchema = z.object({
  /** Null takes the role off. */
  role: LibraryIdSchema.nullable().optional(),
  keepSkill: LibraryIdSchema.optional(),
  dropSkill: LibraryIdSchema.optional(),
});
export type LibraryChoice = z.infer<typeof LibraryChoiceSchema>;

/** What is chosen, in the order in which it goes into a prompt. */
export const chosenTexts = (chosen: ChosenTexts | null | undefined): LibraryText[] => [
  ...(chosen?.role ? [chosen.role] : []),
  ...(chosen?.skills ?? []),
];

export const isTooLongTogether = (texts: readonly Pick<TurnText, 'text'>[]): boolean =>
  texts.reduce((sum, { text }) => sum + text.length, 0) > LIBRARY_LIMITS.together;

export const viewChosen = (chosen: ChosenTexts | null | undefined): ChosenView => ({
  role: chosen?.role ? { id: chosen.role.id, name: chosen.role.name } : null,
  skills: (chosen?.skills ?? []).map(({ id, name }) => ({ id, name })),
});
