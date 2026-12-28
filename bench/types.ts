import type { ProviderId } from '../src/shared/types.js';
import type { Conversation } from './conversation.js';
import type { Grade } from './grade.js';

export const SUITES = ['pelican', 'exam', 'teamwork'] as const;
export type SuiteId = (typeof SUITES)[number];

export const TEAM_MODES = ['auto', 'parallel', 'council', 'collaborate'] as const;
export type EntryMode = 'single' | (typeof TEAM_MODES)[number];

/** One contender: a mode, plus the provider when only one is used. */
export interface Entry {
  id: string;
  mode: EntryMode;
  provider?: ProviderId;
}

export interface JudgedAnswer extends Grade {
  /** Set when each agent is judged on its own reply. */
  agent: ProviderId | null;
  text: string;
  expected?: string;
  svg?: string;
}

export interface CallCount {
  /** Without failures, fallbacks or revision rounds, and with Auto keeping to one model. */
  usual: number;
  max: number;
}

export interface BenchTask {
  id: string;
  suite: SuiteId;
  /** Only tasks in one group are ever added up or compared. */
  group: string;
  title: string;
  prompt: string;
  level?: number;
  category?: string;
  repeat: number;
  modes: readonly EntryMode[];
  /** Needs these providers to be available, for prompts that name them. */
  needs?: readonly ProviderId[];
  /** Tests whether a team starts, so at least two providers must be available. */
  needsTeam?: boolean;
  calls: (mode: EntryMode, agents: number) => CallCount;
  run: (conversation: Conversation) => Promise<JudgedAnswer[]>;
}

export const ALL_MODES: readonly EntryMode[] = ['single', ...TEAM_MODES];

const MAX_TEAM_SUBTASKS = 3;

/** Model calls the app can start for one prompt, counted from its run steps. */
export function turnCalls(mode: EntryMode, agents: number): CallCount {
  switch (mode) {
    case 'single':
      return { usual: 1, max: 1 };
    case 'parallel':
      return { usual: agents, max: agents };
    case 'council':
      // Drafts, critiques, then a synthesis that may be retried once and tried by every other agent.
      return { usual: 2 * agents + 1, max: 3 * agents + 1 };
    case 'collaborate': {
      const subtasks = Math.min(MAX_TEAM_SUBTASKS, agents);
      return {
        usual: 1 + 2 * subtasks + 1,
        // Plan and final step tried by every agent, all but one subtask reassigned, everyone reviews, one full revision.
        max: 2 * agents + 1 + MAX_TEAM_SUBTASKS + (MAX_TEAM_SUBTASKS - 1) + agents + MAX_TEAM_SUBTASKS,
      };
    }
    case 'auto': {
      const worst = Math.max(...(['parallel', 'council', 'collaborate'] as const).map((m) => turnCalls(m, agents).max));
      // One extra call for the routing classifier.
      return { usual: 2, max: 1 + worst };
    }
  }
}
