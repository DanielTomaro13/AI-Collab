import type { TaskClass } from './types.js';

export const TASK_CLASS_LABELS: Record<TaskClass, string> = {
  coding: 'Coding task',
  reasoning: 'Reasoning task',
  research: 'Research task',
  current_events: 'Current events',
  creative: 'Creative task',
  multimodal: 'Picture task',
  chat: 'Quick chat',
  other: 'General task',
};
