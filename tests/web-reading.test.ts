// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { MessageRecord, RunRoundRecord } from '../src/shared/types.js';
import { withPeerNames } from '../src/web/lib/council.js';
import { renderSafeMarkdown } from '../src/web/lib/markdown.js';
import { namePeers } from '../src/web/lib/readable.js';

function html(markdown: string): HTMLElement {
  const box = document.createElement('div');
  box.innerHTML = renderSafeMarkdown(markdown);
  return box;
}

describe('Names in a critique', () => {
  const names = { proposal_A: 'Grok', proposal_B: 'Codex' };

  it('puts names where the letters were', () => {
    expect(namePeers('proposal_A is short, Proposal B is not. `proposal_A` wins.', names)).toBe(
      'Grok is short, Codex is not. Grok wins.',
    );
  });

  it('keeps a letter nobody stands for, and code as it is', () => {
    expect(namePeers('proposal_C\n```\nproposal_A = 1\n```', names)).toBe(
      'Proposal C\n```\nproposal_A = 1\n```',
    );
    expect(namePeers('Run `cat proposal_A.md`', names)).toBe('Run `cat proposal_A.md`');
  });

  const critique = (id: string, agentId: string, content: string) =>
    ({ id, agentId, content, roundId: 'r2', kind: 'critique' }) as unknown as MessageRecord;
  const rounds = [
    {
      id: 'r2',
      labelMapJson: JSON.stringify({
        claude: { proposal_A: 'grok', proposal_B: 'codex' },
        grok: { proposal_A: 'codex', proposal_B: 'claude' },
      }),
    },
  ] as unknown as RunRoundRecord[];

  it('reads every reviewer with the order that reviewer saw', () => {
    const shown = withPeerNames(
      [critique('1', 'claude', 'proposal_A'), critique('2', 'grok', 'proposal_A')],
      rounds,
    );
    expect(shown.map((m) => m.content)).toEqual(['Grok', 'ChatGPT']);
  });

  it('does not guess for a critique that was written twice', () => {
    const shown = withPeerNames(
      [critique('1', 'claude', 'proposal_A'), critique('2', 'claude', 'proposal_B')],
      rounds,
    );
    expect(shown.map((m) => m.content)).toEqual(['Proposal A', 'Proposal B']);
  });

  it('hands out the same objects again, so that nothing is drawn twice', () => {
    const messages = [critique('1', 'claude', 'proposal_A')];
    expect(withPeerNames(messages, rounds)[0]).toBe(withPeerNames(messages, rounds)[0]);
  });
});

describe('What an answer may look like', () => {
  it('drops class names that are not from the renderer', () => {
    const box = html('<div class="btn-primary toast">Text</div>\n\n<p class="language-js x">Hi</p>');
    expect(box.querySelector('.btn-primary, .toast, .x')).toBeNull();
    expect(box.textContent).toContain('Text');
  });

  it('keeps the frames around code and tables', () => {
    const box = html('```js\nlet a;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    expect(box.querySelector('.code-block-wrap code')).not.toBeNull();
    expect(box.querySelector('.table-scroll-wrap table')).not.toBeNull();
  });

  it('shows which tasks of a list are done', () => {
    const items = [...html('- [x] Book the room\n- [ ] Send the invitations').querySelectorAll('li')];
    expect(items.map((li) => li.textContent?.trim())).toEqual([
      '☑ Book the room',
      '☐ Send the invitations',
    ]);
  });
});
