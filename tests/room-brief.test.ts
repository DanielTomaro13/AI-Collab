import { afterEach, describe, expect, it } from 'vitest';
import { briefHas } from '../src/shared/brief.js';
import { bootEngine, closeAll, fenced } from './engine-harness.js';

afterEach(closeAll);

const PATCH = '## Locked Decisions\n- Use the big hall';

describe('whether the Room Brief already has a text', () => {
  it('does not care about blank lines and spaces', () => {
    expect(briefHas(`Goal: a party\n\n##  Locked Decisions \n\n\t- Use the  big hall\n\nMore`, PATCH)).toBe(true);
    expect(briefHas(PATCH, `\n${PATCH}\n\n`)).toBe(true);
  });

  it('only counts whole lines in one piece', () => {
    expect(briefHas('- Use the big hall and the garden', '- Use the big hall')).toBe(false);
    expect(briefHas('- Use the big hall', '- Use the big hall\n- Start at noon')).toBe(false);
    expect(briefHas('## Locked Decisions\n- Start at noon\n- Use the big hall', PATCH)).toBe(false);
    expect(briefHas('', PATCH)).toBe(false);
    expect(briefHas('Anything', ' \n ')).toBe(false);
  });
});

describe('a choice that adds to the Room Brief', () => {
  it('leaves the Brief as it is when it says so already, and still counts as made', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) =>
      phase === 'synthesis'
        ? fenced('S', 'ai-collab-verdict', {
            consensus: 'unanimous',
            confidence: 0.8,
            brief_patch: PATCH,
            decision_card: {
              prompt: 'Which hall?',
              options: [
                { id: 'big', label: 'The big one', action: 'apply_brief' },
                { id: 'other', label: 'Another one', action: 'followup', promptText: 'Look again.' },
              ],
            },
          })
        : undefined;
    const thread = t.thread();
    const run = await t.finish((await t.start(thread.id, 'council')).id);
    const briefMd = `Goal: a party\n\n${PATCH}`;
    await t.api(`/api/threads/${thread.id}/brief`, 'PATCH', { briefMd });

    const [message] = t.messages(run.id, 'synthesis');
    const res = await t.api<{ briefMd: string; previousBriefMd: string }>(
      `/api/decisions/${message!.id}/resolve`,
      'POST',
      { optionId: 'big' },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ briefMd, previousBriefMd: briefMd });
    expect(t.server.repo.getThread(thread.id)!.briefMd).toBe(briefMd);
    expect(t.events(run.id, 'brief.updated')).toEqual([]);
    expect(t.events(run.id, 'decision.resolved')).toHaveLength(1);
  });
});
