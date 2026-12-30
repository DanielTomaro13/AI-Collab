import { afterEach, describe, expect, it } from 'vitest';
import { exportFileName } from '../src/shared/file-name.js';
import type { ProviderId } from '../src/shared/types.js';
import { bootEngine, closeAll, fenced, review } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const read = async (e: Engine, threadId: string, query = '') =>
  (await fetch(`${e.server.baseUrl}/api/threads/${threadId}/export${query}`)).text();

/** The lines that show how a text is divided, without the clock times of the answers. */
const outline = (markdown: string) =>
  markdown
    .split('\n')
    .filter((line) => line.startsWith('#'))
    .map((line) => line.replace(/ · (\d+ \w+ \d+, )?\d\d:\d\d$/, ''));

describe('a conversation as a text file', () => {
  it('has the answer of a team first, and then how the team got there', async () => {
    const e = await bootEngine();
    const { repo } = e.server;
    e.h.script = ({ phase, agent }) =>
      phase === 'review' && agent === 'grok'
        ? review({ criticalGap: true, gaps: ['s1: no money\nfor music'], patchedSections: [{ section: 's1', patch: 'Add 50 euros.' }] })
        : undefined;
    const { id } = e.thread({ title: 'Street party', briefMd: '# About us\n\nWe are 20 neighbours.' });
    const run = await e.start(id, 'collaborate');
    await e.finish(run.id);
    const prompt = e.messages(run.id, 'prompt')[0]!;
    const final = e.messages(run.id, 'team_converge')[0]!;
    repo.createAttachment({
      messageId: prompt.id,
      filename: 'garden.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1,
      storagePath: 'garden.jpg',
    });
    repo.updateMessageSources(e.messages(run.id, 'subtask')[0]!.id, {
      citations: [{ url: 'https://example.com/rules', title: 'Rules for\nstreets' }],
      activity: [],
    });
    const asked = repo.createTeamQuestion({ runId: run.id, from: 'grok', to: 'claude', question: 'Who pays?' });
    repo.answerTeamQuestion(asked.id, 'The street does.', final.id);
    repo.createTeamQuestion({ runId: run.id, from: 'claude', to: 'grok', question: 'And who cleans?' });

    const text = await read(e, id);
    expect(outline(text)).toEqual([
      '# Street party',
      '## Room Brief',
      '### About us',
      '## Question 1',
      '### Team answer · Claude',
      '### How the team did it',
      '#### Plan · Claude',
      '#### Part: Budget · Claude',
      '#### Part: Budget, fixed after the check · Claude',
      '#### Part: Food · Antigravity',
      '#### Part: Permits · Grok',
      '#### What they asked each other',
      '#### Check · Claude',
      '#### Check · Antigravity',
      '#### Check: a serious gap · Grok',
    ]);
    expect(text).toContain('USER_PROMPT plan the party\n\n[Picture: garden.jpg]\n\n*Team: Antigravity, Claude and Grok*');
    expect(text).toContain('MERGED ANSWER\n\n**Consensus reached · 80% sure**\n\nRecommendation: go\n\nSources:\n\n- Rules for streets: https://example.com/rules');
    expect(text).toContain('Goal: GOAL_TEXT plan a street party\n\n1. Budget (Claude)\n2. Food (Antigravity)\n3. Permits (Grok)');
    expect(text).toContain('**Grok asked Claude:** Who pays?\n\n**Claude:** The street does.');
    expect(text).toContain('**Claude asked Grok:** And who cleans?\n\n*Grok did not answer*');
    expect(text).toContain('Missing or wrong:\n\n- Budget: no money for music\n\nFix for Budget:\n\nAdd 50 euros.');
    for (const internal of [id, run.id, 'ai-collab-', '```', 'converge', 'subtask', 'undefined', 'null']) {
      expect(text, internal).not.toContain(internal);
    }
  });

  it('shows drafts and checks under the answer they led to, with names instead of letters', async () => {
    const e = await bootEngine();
    e.h.script = ({ phase }) =>
      phase === 'critique'
        ? fenced('I like proposal_A.', 'ai-collab-verdict', { stance: 'revised', confidence: 0.7 })
        : undefined;
    const { id } = e.thread({ title: 'Holiday' });
    const run = await e.start(id, 'council');
    await e.finish(run.id);
    const text = await read(e, id);
    const lines = outline(text);
    expect(lines[2]).toMatch(/^### Final answer · /);
    expect(lines[3]).toBe('### How they got there');
    expect(lines.slice(4).map((line) => line.split(' · ')[0])).toEqual([
      ...Array(3).fill('#### Draft'),
      ...Array(3).fill('#### Check'),
    ]);
    expect(text).toContain('SYNTHESIS\n\n**Majority verdict · 70% sure**');
    expect(text).toMatch(/I like (Claude|Grok|Antigravity)\.\n\n\*Changed its view\*/);
    expect(text).not.toContain('proposal_A');
  });

  it('has the result of a workflow first, and then its steps with their names and everybody who took part', async () => {
    const e = await bootEngine();
    const { id } = e.thread({ title: 'Lease' });
    e.h.script = ({ phase }) => (phase === 'direct' ? `TEXT_${e.calls.length}` : undefined);
    let first: string | undefined;
    const part = async (number: number, title: string, agents: ProviderId[]) => {
      const run = await e.start(id, 'parallel', {
        content: 'Is this lease fair?',
        selectedAgents: agents,
        extras: {
          texts: agents.map((only) => ({ kind: 'step' as const, name: title, short: '', text: title, only })),
          partOf: { workflow: 'w', part: number, of: 3, title: 'Two readers' },
          ...(first ? { sameQuestionAs: first } : {}),
        },
      });
      await e.finish(run.id);
      first ??= run.id;
    };
    await part(1, 'Read it alone', ['claude', 'grok']);
    const steps = ['### Read it alone · Claude', '### Read it alone · Grok'];
    expect(outline(await read(e, id)).slice(2)).toEqual(steps);
    await part(2, 'Compare', ['claude']);
    await part(3, 'Write the answer', ['antigravity']);

    const text = await read(e, id);
    expect(outline(text)).toEqual([
      '# Lease',
      '## Question 1',
      '### Answer · Antigravity',
      '### How they got there',
      ...steps.map((step) => `#${step}`),
      '#### Compare · Claude',
    ]);
    expect(text).toContain('Is this lease fair?\n\n*Two readers: Claude, Grok and Antigravity*\n\n### Answer');
    expect(text.match(/TEXT_\d/g)).toHaveLength(4);
  });

  it('tells the time where the owner is, and the date only when it changes', async () => {
    const e = await bootEngine();
    const { repo } = e.server;
    const { id } = e.thread({ title: 'Clock' });
    const at = (messageId: string, time: number) =>
      repo.db.run('UPDATE messages SET created_at = ? WHERE id = ?', time, messageId);
    const run = await e.start(id, 'parallel');
    await e.finish(run.id);
    const answers = e.messages(run.id, 'reply');
    at(e.messages(run.id, 'prompt')[0]!.id, Date.UTC(2026, 11, 28, 14, 30));
    at(answers[0]!.id, Date.UTC(2026, 11, 28, 14, 31));
    at(answers[1]!.id, Date.UTC(2026, 11, 28, 15, 5));

    const tokyo = await read(e, id, '?timeZone=Asia/Tokyo');
    expect(tokyo).toContain('## Question 1 · 28 Dec 2026, 23:30');
    expect(tokyo).toMatch(/### Answer · \w+ · 23:31\n/);
    expect(tokyo).toMatch(/### Answer · \w+ · 29 Dec 2026, 00:05\n/);
    expect(await read(e, id, '?timeZone=America/New_York')).toContain('## Question 1 · 28 Dec 2026, 09:30');
    expect(await read(e, id, '?timeZone=nowhere')).toContain('## Question 1 · 28 Dec 2026, ');
  });

  it('says in plain words why there is no answer, and leaves out what a later try replaced', async () => {
    const e = await bootEngine();
    const { repo } = e.server;
    const { id } = e.thread({ title: 'Trouble' });
    const run = await e.start(id, 'parallel');
    await e.finish(run.id);
    const failed = (agentId: ProviderId, content = '') =>
      repo.createMessage({
        threadId: id,
        runId: run.id,
        role: 'assistant',
        kind: 'reply',
        agentId,
        content,
        status: 'error',
        errorCode: 'CLI_AUTH_EXPIRED',
      });
    const early = failed('claude', 'First try');
    repo.db.run('UPDATE messages SET created_at = 1 WHERE id = ?', early.id);
    failed('grok');
    const text = await read(e, id);
    expect(text).not.toContain('First try');
    expect(text).toContain('*Grok needs you to log in again.*');
    expect(text).not.toContain('CLI_AUTH_EXPIRED');
  });

  it('keeps every question of a long conversation, and code as it is', async () => {
    const e = await bootEngine();
    const { repo } = e.server;
    const { id } = e.thread({ title: 'Long' });
    for (let i = 1; i <= 60; i += 1) {
      const prompt = repo.createMessage({ threadId: id, role: 'user', kind: 'prompt', content: `Number ${i}` });
      repo.createRun({
        threadId: id,
        mode: 'parallel',
        quality: 'fast',
        status: 'completed',
        selectedAgents: ['claude'],
        triggerMsgId: prompt.id,
        configSnapshot: {},
      });
    }
    repo.createMessage({ threadId: id, role: 'user', kind: 'prompt', content: '# Big\n\n```sh\n# a comment\n```\n\n##### Small' });
    const text = await read(e, id);
    expect(outline(text).filter((line) => line.startsWith('## Question'))).toHaveLength(61);
    expect(text.match(/\*Ask Selected: Claude\*/g)).toHaveLength(60);
    expect(text).toContain('### Big\n\n```sh\n# a comment\n```\n\n###### Small');
  });
});

describe('its file name', () => {
  it('is the title, in any language, without what a system does not accept', () => {
    expect(exportFileName('Street party')).toBe('Street party.md');
    expect(exportFileName('Straßenfest: 東京/München? "ja"')).toBe('Straßenfest 東京 München ja.md');
    expect(exportFileName('..\\..\\etc\u0000\n')).toBe('etc.md');
    expect(exportFileName('a\u202Etxt.exe')).toBe('a txt.exe.md');
    expect(exportFileName(' ??? ')).toBe('Conversation.md');
    expect(exportFileName('🎉'.repeat(80))).toBe(`${'🎉'.repeat(60)}.md`);
  });

  it('goes with the file', async () => {
    const e = await bootEngine();
    const { id } = e.thread({ title: 'Straßenfest (50%) – "ja"' });
    const res = await fetch(`${e.server.baseUrl}/api/threads/${id}/export`);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    const header = res.headers.get('content-disposition')!;
    expect(header).toContain('filename="Stra_enfest (50_) _ ja.md"');
    expect(decodeURIComponent(/filename\*=UTF-8''(\S+)$/.exec(header)![1]!)).toBe('Straßenfest (50%) – ja.md');
    expect((await fetch(`${e.server.baseUrl}/api/threads/missing/export`)).status).toBe(404);
  });
});
