import { describe, expect, it } from 'vitest';
import { mentionInstead, parseMentions } from '../src/shared/mentions.js';

describe('asking another agent instead', () => {
  it.each([
    ['@claude Is this right?', '@grok Is this right?'],
    ['Look at this, @Claude', 'Look at this, @grok'],
    ['@claude @chatgpt Is this right?', '@grok Is this right?'],
    ['Ask (@claude) and\n@codex too', 'Ask (@grok) and\ntoo'],
    ['`@claude` stays, @claude goes', '`@claude` stays, @grok goes'],
    ['Nobody is named, me@claude.example', 'Nobody is named, me@claude.example'],
  ])('%s', (before, after) => {
    expect(mentionInstead(before, 'grok')).toBe(after);
    expect(parseMentions(after).mentionedAgents).toEqual(after === before ? null : ['grok']);
  });
});
