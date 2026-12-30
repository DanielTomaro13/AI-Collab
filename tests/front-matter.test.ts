import { describe, expect, it } from 'vitest';
import { FrontMatterError, readFrontMatter } from '../src/shared/front-matter.js';

const file = (head: string, body = '') => `---\n${head}\n---\n${body}`;
const headOf = (head: string) => ({ ...readFrontMatter(file(head)).head });
const lenient = (text: string) => readFrontMatter(text, { lenient: true });

describe('the head of a library file', () => {
  it('reads each form that it knows, always as text', () => {
    const head = headOf(
      [
        'name: morning-briefing',
        'title:   Morning briefing   ',
        'example: "Hi Tom, the price of 1,240: \\"only\\" until Friday.\\nBye"',
        "ask: 'What''s it about?'",
        'needs: [web, "folder", connection:mail]',
        'nothing: []',
        'remembers: 5',
        'on: true',
        'empty:',
        '# a comment',
        '',
        'link: https://example.com/a#part # and why',
        'prefer:',
        '  - grok',
        '  - "claude" # best',
        'helps:',
        '- web',
      ].join('\n'),
    );
    expect(head).toEqual({
      name: 'morning-briefing',
      title: 'Morning briefing',
      example: 'Hi Tom, the price of 1,240: "only" until Friday.\nBye',
      ask: "What's it about?",
      needs: ['web', 'folder', 'connection:mail'],
      nothing: [],
      remembers: '5',
      on: 'true',
      empty: '',
      link: 'https://example.com/a#part',
      prefer: ['grok', 'claude'],
      helps: ['web'],
    });
  });

  it('reads the same forms one level below a key', () => {
    expect(
      headOf(
        'metadata:\n  ai-collab-title: Answer this message\n  tags: [a, b]\n  list:\n    - one\n    - two\n  long: |\n    First\n      second\nname: x',
      ),
    ).toEqual({
      metadata: { 'ai-collab-title': 'Answer this message', tags: ['a', 'b'], list: ['one', 'two'], long: 'First\n  second' },
      name: 'x',
    });
  });

  it('keeps the lines of a "|" block and joins those of a ">" block', () => {
    expect(headOf('a: |\n  One: two\n\n  # three\n    in\n\nb: >-\n  One\n  two\n\n  three\n  four\nc: end')).toEqual({
      a: 'One: two\n\n# three\n  in',
      b: 'One two\nthree four',
      c: 'end',
    });
  });

  it('joins plain text that goes on further in', () => {
    expect(headOf('description: Use when somebody\n  asks for a summary\n  of a text.\nname: x')).toEqual({
      description: 'Use when somebody asks for a summary of a text.',
      name: 'x',
    });
  });

  it('gives the text below without empty lines around it, whatever ends its lines', () => {
    const text = '\uFEFF---\r\nname: x\r\n---\r\n\r\n  First\r\n\r\n---\r\nlast\r\n\r\n';
    expect(readFrontMatter(text)).toMatchObject({ head: { name: 'x' }, body: '  First\n\n---\nlast', leftOut: [] });
  });

  it.each([
    ['no head at all', 'name: x', 1],
    ['a head that does not end', '---\nname: x\n', 1],
    ['a line that is no key', file('name: x\njust text'), 3],
    ['the same key twice', file('name: x\nname: y'), 3],
    ['a colon in plain text', file('description: Use when: always'), 2],
    ['a tab in front', file('metadata:\n\ttitle: x'), 3],
    ['two levels below a key', file('a:\n  b:\n    c: d'), 4],
    ['a line that is further in for no reason', file('a: [x]\n  b: c'), 3],
    ['quotation marks that are not closed', file('a: "x'), 2],
    ['something after quotation marks', file('a: "x" y'), 2],
    ['an unknown escape', file('a: "\\u0041"'), 2],
    ['a list over several lines', file('a: [x,\n  y]'), 2],
    ['a list with an empty place', file('a: [x,, y]'), 2],
    ['a mapping in braces', file('a: {b: c}'), 2],
    ['an anchor', file('a: &x y'), 2],
    ['an alias', file('a: *x'), 2],
    ['a tag', file('a: !!python/object x'), 2],
  ])('refuses %s, with its line', (_what, text, line) => {
    expect(() => readFrontMatter(text)).toThrow(FrontMatterError);
    try {
      readFrontMatter(text);
    } catch (err) {
      expect((err as FrontMatterError).line).toBe(line);
    }
  });
});

describe('the head of a file from elsewhere', () => {
  it('skips what it cannot read with all that belongs to it, and names it', () => {
    const read = lenient(
      file(
        [
          'name: notes',
          'hooks:',
          '  before:',
          '    - run: something',
          'servers: {a: b}',
          'tools: [Read,',
          '  Write]',
          'just text',
          'description: Turns notes into tasks.',
          'description: Another one.',
        ].join('\n'),
        'Do it.',
      ),
    );
    expect(read.head).toMatchObject({ name: 'notes', description: 'Turns notes into tasks.' });
    expect(read.leftOut).toEqual(['before', 'servers', 'tools', 'just text', 'description']);
    expect(read.body).toBe('Do it.');
  });

  it('takes a file without a head as text', () => {
    expect(lenient('\n# Title\n\nText\n')).toEqual({ head: {}, body: '# Title\n\nText', leftOut: [] });
    expect(lenient('---\nname: x')).toMatchObject({ head: {}, body: '---\nname: x' });
  });

  it('never touches what all objects share', () => {
    const { head } = lenient(file('__proto__:\n  polluted: yes\nconstructor: x\ntoString: y'));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(head)).toEqual(['__proto__', 'constructor', 'toString']);
  });

  it('comes to an end with any text, and quickly', () => {
    const parts = ['a:', ' b:', '- c', '  - d', '[', ']', '"', "'", '|', '>', '#', '\t', 'x: y', '   ', ': ', '\\', '&', ','];
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const startedAt = Date.now();
    for (let i = 0; i < 3000; i++) {
      const rows = Array.from({ length: random(9) }, () =>
        Array.from({ length: random(5) }, () => parts[random(parts.length)]).join(''),
      );
      expect(() => lenient(file(rows.join('\n')))).not.toThrow();
    }
    lenient(file(`a: ${'x '.repeat(200_000)}\nb: "${'\\"'.repeat(100_000)}\nc: [${'a,'.repeat(20_000)}]`));
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });
});
