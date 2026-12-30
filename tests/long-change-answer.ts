import { expect } from 'vitest';
import { withProjectText } from '../src/server/adapters/registry.js';
import { changeRulesFor, createBlockFilter, newMark, parseBlocks } from '../src/server/changes/blocks.js';
import { placeBlocks } from '../src/server/changes/place.js';
import type { TurnAccess } from '../src/shared/access.js';
import type { ProviderAdapter } from '../src/shared/types.js';

/**
 * File texts reach the model as they are, and a long answer with blocks comes back as it was
 * written. `play` sets what the stand-in for the model answers, `told` is what it was asked.
 */
export async function passesOnChanges(o: {
  adapter: ProviderAdapter;
  access?: TurnAccess;
  copyDir: string;
  prompt?: string;
  play: (answer: string) => void;
  told: () => string;
}): Promise<void> {
  const mark = newMark();
  const odd = "\tcost = \"$& $1 $$\" + '\\\\n \\u0041' + `${x}`;  // 你好 😀 é <b>&amp;</b> @src/main.js ";
  const code = (name: string) =>
    Array.from({ length: 900 }, (_, i) => (i % 9 === 0 ? odd : i % 7 === 0 ? '' : `  ${name}(${i}); // { "type": "end" }`)).join('\n');
  const before = `start\n${code('old')}\nend\n`;
  const after = `start\n${code('changed')}\nend\n`;
  const answer = [
    'Two files.',
    `${mark} ABOUT src/big.js: Uses the new name.`,
    `${mark} CHANGE src/big.js\n${code('old')}\n${mark} TO\n${code('changed')}\n${mark} END`,
    `${mark} NEW docs/notes.md\n# Notes\n\n\`\`\`js\n${code('note')}\n\`\`\`\n${mark} END`,
    'That is all.',
  ].join('\n');
  expect(answer.length).toBeGreaterThan(90_000);

  o.play(answer);
  const changeRules = changeRulesFor({ mark, changes: true, asText: !o.access });
  const filter = createBlockFilter(mark);
  let shown = '';
  let fullText = '';
  for await (const event of o.adapter.streamTurn(
    withProjectText({
      runId: 'run', threadId: 'thread', provider: o.adapter.id, quality: 'fast', signal: new AbortController().signal,
      systemPrompt: 'Answer briefly.', prompt: o.prompt ?? 'Hello', projectText: before, changeRules,
      ...(o.access ? { access: o.access } : {}),
    }),
  )) {
    expect(event.type, JSON.stringify(event)).not.toBe('error');
    if (event.type === 'text_delta') shown += filter.push(event.text);
    if (event.type === 'done') fullText = event.fullText;
  }
  expect(o.told()).toContain(before);
  expect(o.told()).toContain(changeRules);
  expect((shown + filter.end()).trim()).toBe('Two files.\n\nThat is all.');

  const { blocks, broken } = parseBlocks(fullText, { mark, copyDir: o.copyDir });
  expect(broken).toEqual([]);
  const placed = placeBlocks(blocks, {
    read: (file) => (file === 'src/big.js' ? { path: file, text: before } : null),
    problemOf: () => null,
    changedSince: () => false,
  });
  expect(placed.failed).toEqual([]);
  expect(placed.files.map((file) => file.after)).toEqual([after, `# Notes\n\n\`\`\`js\n${code('note')}\n\`\`\`\n`]);
}
