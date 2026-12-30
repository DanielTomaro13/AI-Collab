import { afterEach, describe, expect, it } from 'vitest';
import { withoutZero } from '../src/server/adapters/reply-checks.js';
import { bootEngine, closeAll } from './engine-harness.js';

afterEach(closeAll);

const WRITTEN = 'The first half.\0 The second half, with \0\0 between, and the end.';
const READ = 'The first half. The second half, with  between, and the end.';

describe('the sign with the code 0 in an answer', () => {
  it('cuts nothing off what is stored, shown and handed on', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) => (phase === 'service' ? 'Two\0 halves' : phase === 'direct' ? WRITTEN : undefined);
    const thread = t.thread({ title: 'New Conversation' });
    const run = await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(run.status).toBe('completed');
    expect(t.messages(run.id).filter(({ agentId }) => agentId === 'claude').map(({ content }) => content)).toEqual([READ]);
    await t.waitFor(() => t.server.repo.getThread(thread.id)?.title === 'Two halves', 'the title');

    const council = await t.finish((await t.start(thread.id, 'council', { selectedAgents: ['claude', 'grok'] })).id);
    expect(council.status).toBe('completed');
    expect(t.calls.map(({ prompt }) => prompt).join('')).not.toContain('\0');
    expect(t.of('draft')[0]!.prompt).toContain(READ);
  });

  it('is all that changes', () => {
    const kept = [
      { type: 'text_delta', text: 'a\tb\u200b\r\n' },
      { type: 'done', fullText: 'a\u0007b', thinking: '', durationMs: 1 },
      { type: 'error', code: 'X', message: 'a', retryable: false },
    ] as const;
    for (const event of kept) expect(withoutZero(event)).toBe(event);
    expect(withoutZero({ type: 'thinking_delta', text: '\0a' })).toEqual({ type: 'thinking_delta', text: 'a' });
    expect(withoutZero({ type: 'done', fullText: 'a\0', thinking: 'b\0', durationMs: 1 })).toEqual({ type: 'done', fullText: 'a', thinking: 'b', durationMs: 1 });
  });
});
