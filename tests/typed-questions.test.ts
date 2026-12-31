import { afterEach, describe, expect, it } from 'vitest';
import { bootEngine, closeAll, fenced } from './engine-harness.js';

afterEach(closeAll);

type App = Awaited<ReturnType<typeof bootEngine>>;

/** The questions of a conversation, and whether the owner typed them. */
const questions = (t: App, threadId: string) =>
  t.server.repo
    .listMessages(threadId)
    .filter(({ role, kind }) => role === 'user' && kind === 'prompt')
    .map(({ content, typed }) => [content, typed ?? false]);

/** As the message box sends it. */
async function send(t: App, threadId: string, content: string): Promise<string> {
  const { status, body } = await t.api<{ run: { id: string } }>(`/api/threads/${threadId}/runs`, 'POST', {
    content,
    mode: 'parallel',
    routing: 'manual',
    selectedAgents: ['claude'],
  });
  expect(status).toBe(202);
  await t.finish(body.run.id);
  return body.run.id;
}

const untilThere = async (t: App, threadId: string, count: number) => {
  await t.waitFor(() => questions(t, threadId).length === count, 'the question');
  await t.server.engine.waitForIdle();
};

describe('a question that the owner typed', () => {
  it('is marked, and nothing else about the run changes', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const runId = await send(t, id, 'Use euros.');
    expect(questions(t, id)).toEqual([['Use euros.', true]]);
    expect(JSON.stringify(t.server.repo.getRun(runId))).not.toContain('typed');
    const { body } = await t.api<{ messages: { typed?: boolean }[] }>(`/api/threads/${id}`);
    expect(body.messages.map(({ typed }) => typed)).toEqual([true, undefined]);
  });

  it('is marked when it waited for an answer first', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    t.h.before = ({ prompt }) => (prompt.includes('And in English') ? undefined : held);
    const run = await t.start(id, 'parallel', { content: 'FIRST', selectedAgents: ['claude'] });
    const { status } = await t.api(`/api/threads/${id}/waiting`, 'POST', {
      id: 'wait-0001', content: 'And in English', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'],
      quality: 'fast', waitsFor: 'answer',
    });
    expect(status).toBeLessThan(300);
    finish();
    await t.finish(run.id);
    await untilThere(t, id, 2);
    expect(questions(t, id)).toEqual([['FIRST', false], ['And in English', true]]);
  });
});

describe('a question that a button or a task sent', () => {
  it('is not marked: a decision card, a shortcut, and asking again', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) =>
      phase === 'synthesis'
        ? fenced('SYNTHESIS', 'ai-collab-verdict', {
            consensus: 'split',
            confidence: 0.6,
            decision_card: { prompt: 'Which day?', options: [{ id: 'sun', label: 'Sunday', action: 'followup' }, { id: 'sat', label: 'Saturday', action: 'followup' }] },
          })
        : undefined;
    const { id } = t.thread();
    const council = await t.start(id, 'council', { content: 'Which day?', typed: true });
    await t.finish(council.id);
    await t.api(`/api/decisions/${t.messages(council.id, 'synthesis')[0]!.id}/resolve`, 'POST', { optionId: 'sun' });
    await untilThere(t, id, 2);
    expect(questions(t, id)).toEqual([['Which day?', true], [expect.stringContaining('Sunday'), false]]);

    const again = await t.api<{ run: { id: string } }>(`/api/runs/${council.id}/again`, 'POST', { agentId: 'grok' });
    await t.finish(again.body.run.id);
    expect(questions(t, id).at(-1)).toEqual(['Which day?', false]);

    const { token } = (await t.api<{ token: string }>('/api/tokens', 'POST', { label: 'Phone' })).body;
    const res = await fetch(`${t.server.baseUrl}/api/shortcuts/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'What is a comet?', agents: ['claude'], mode: 'parallel' }),
    });
    const { threadId } = (await res.json()) as { threadId: string };
    await t.server.engine.waitForIdle();
    expect(questions(t, threadId)).toEqual([['What is a comet?', false]]);
  });

  it('is still not marked when it is put into the message box and sent as it was', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    await t.finish((await t.start(id, 'parallel', { content: 'Every morning: the news.', selectedAgents: ['claude'] })).id);
    await send(t, id, ' every morning:  the news. ');
    await send(t, id, 'Every morning: the news, and always in English.');
    expect(questions(t, id).map(([, typed]) => typed)).toEqual([false, false, true]);
  });

  it('is compared only with questions of about its size, however long the conversation is', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const ask = (content: string) => t.server.repo.createMessage({ threadId: id, role: 'user', kind: 'prompt', content, status: 'completed' });
    const question = 'Every morning: the news.';
    [question, ` ${question.toUpperCase()} `, 'x'.repeat(60_000)].forEach(ask);
    expect(t.server.repo.listQuestionsLike(id, question)).toHaveLength(2);
    await send(t, id, question);
    expect(questions(t, id).at(-1)).toEqual([question, false]);
    // One way of writing an accent takes three times the room of the other.
    const accents = '\uac01'.repeat(5000);
    ask(accents.normalize('NFD'));
    expect(t.server.repo.listQuestionsLike(id, accents)).toHaveLength(1);
  });

  it('does not take the mark from what the owner typed before', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const runId = await send(t, id, 'Use euros.');
    const again = await t.api<{ run: { id: string } }>(`/api/runs/${runId}/again`, 'POST', { agentId: 'grok' });
    await t.finish(again.body.run.id);
    await send(t, id, 'Use euros.');
    expect(questions(t, id).map(([, typed]) => typed)).toEqual([true, false, true]);
  });
});
