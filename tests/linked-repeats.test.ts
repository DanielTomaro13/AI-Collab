import { describe, expect, it } from 'vitest';
import { withoutCircle, withoutMarks } from '../src/server/linked/repeats.js';

const ROUND = 'We walk along the river,\nand the river walks along.\n';

describe('a text that ends in a circle', () => {
  it('ends behind the first round, wherever the last one was cut', () => {
    for (const cut of [0, 7, 30]) {
      const text = `It was morning.\n${ROUND.repeat(40).slice(0, -1 - cut)}`;
      expect(withoutCircle(text, 'Tell me a story.')).toBe(`It was morning.\n${ROUND.trim()}`);
    }
    expect(withoutCircle(`So:\n${'\n'.repeat(2_000)}`, 'Why?')).toBe('So:');
    expect(withoutCircle(`So: ${'哈哈哈笑'.repeat(500)}`, '你好吗')).toBe('So: 哈哈哈笑哈哈哈笑');
  });

  it('stays when somebody can have meant it', () => {
    const texts: Record<string, [text: string, question?: string]> = {
      'a refrain': [`${'We walked all day.\n'.repeat(3)}${'Oh, the sea, the sea,\nit is calling me home,\nand I will go.\n\n'.repeat(8)}`],
      'a sentence as often as asked': [ROUND.repeat(60), `Write "${ROUND.trim()}" sixty times.`],
      'a word as often as asked': ['Hello! '.repeat(400), 'Say hello four hundred times.'],
      'a sign as often as asked': ['哈'.repeat(2_000), '请写两千个哈字'],
      'equal rows': [`| Day | Done |\n|---|---|\n${'| Monday | open |\n'.repeat(200)}`],
      'rows that are cut': [`| Day | Done |\n|---|---|\n${'| Monday | open |\n'.repeat(200)}| Mon`],
      'numbers': [`a,b,c\n${'0,0,0\n'.repeat(600)}`],
      'a line': ['='.repeat(3_000)],
      'different numbers': [Array.from({ length: 500 }, (_, i) => `Step ${i}: wait.`).join('\n')],
    };
    for (const [name, [text, question = 'Go on.']] of Object.entries(texts)) expect(withoutCircle(text, question), name).toBeNull();
  });
});

describe('the marks around the texts of a question', () => {
  const PROMPT = '<files nonce="a1b2">\nOne\n</files>\n<work_plan nonce="a1b2" by="Study">\nTwo\n</work_plan>';

  it('are taken out of an answer, and no others', () => {
    expect(withoutMarks('<work_plan nonce="a1b2" by="Study">\nMine\n</work_plan>', PROMPT)).toBe('Mine');
    const own = '<script nonce="r4nd0m">go()</script> and <files>';
    expect(withoutMarks(own, PROMPT)).toBe(own);
  });

  it('are looked for quickly in whatever an answer has', () => {
    const began = performance.now();
    for (const text of [`<${'a'.repeat(200_000)}`, '<a '.repeat(70_000), `<a${' nonce="'.repeat(25_000)}`]) withoutMarks(text, PROMPT);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});
