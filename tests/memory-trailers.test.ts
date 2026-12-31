import { describe, expect, it } from 'vitest';
import { REMEMBER_PARAGRAPH } from '../src/server/memory/block.js';
import { extractRemember } from '../src/server/memory/remember.js';
import { TrailerFilter } from '../src/server/orchestrator/trailer-json.js';
import { visibleText } from '../src/web/lib/readable.js';

/** The block in which an AI points at a sentence of the owner, in every form that a model gives it. */

const WORDS = 'From now on use euros.';
const QUESTION = `${WORDS} What does the ferry cost?`;
const PROSE = '### The ferry\nIt costs 12 euros.\n\n```json\n{"price": 12}\n```';
const BODY = JSON.stringify({ words: WORDS });
const BLOCK = `\`\`\`ai-collab-remember\n${BODY}\n\`\`\``;

const extract = (text: string) => extractRemember(text, QUESTION);
const shown = (content: string, status: 'streaming' | 'completed' = 'completed') => visibleText({ kind: 'reply', status, content });

const FORMS: [name: string, text: string][] = [
  ['as asked for', `${PROSE}\n\n${BLOCK}`],
  ['on one line', `${PROSE}\n\n\`\`\`ai-collab-remember ${BODY} \`\`\``],
  ['with no closing fence', `${PROSE}\n\n\`\`\`ai-collab-remember\n${BODY}`],
  ['with Windows line endings', `${PROSE}\n\n${BLOCK}`.replaceAll('\n', '\r\n')],
  ['with tildes', `${PROSE}\n\n~~~ai-collab-remember\n${BODY}\n~~~`],
  ['with four backticks', `${PROSE}\n\n\`\`\`${BLOCK.slice(0, -3).slice(2)}\`\`\`\``],
  ['with a blank before the tag', `${PROSE}\n\n\`\`\` ai-collab-remember\n${BODY}\n\`\`\``],
  ['with a tag in capitals', `${PROSE}\n\n\`\`\`AI-Collab-Remember\n${BODY}\n\`\`\``],
  ['with json before the tag', `${PROSE}\n\n\`\`\`json ai-collab-remember\n${BODY}\n\`\`\``],
  ['with the tag as the first line of a json block', `${PROSE}\n\n\`\`\`json\nai-collab-remember\n${BODY}\n\`\`\``],
  ['with the tag above a json block', `${PROSE}\n\n**ai-collab-remember**\n\`\`\`json\n${BODY}\n\`\`\``],
  ['with the tag and no fence', `${PROSE}\n\nai-collab-remember\n${BODY}`],
  ['right behind the last sentence', `${PROSE}\nThat is all. ${BLOCK}`],
];
/** Not as it was asked for. The Mac takes these out as well, as long as nothing stands behind them. */
const ODD_FORMS: [name: string, text: string][] = [
  ['in a comment', `${PROSE}\n\n<!-- ai-collab-remember ${BODY} -->`],
  ['in a comment of some lines', `${PROSE}\n\n<!-- ai-collab-remember\n${BODY}\n-->`],
  ['as an element', `${PROSE}\n\n<ai-collab-remember>\n${BODY}\n</ai-collab-remember>`],
  ['as an element in a block', `${PROSE}\n\n\`\`\`xml\n<ai-collab-remember>${BODY}</ai-collab-remember>\n\`\`\``],
  ['with the tag in braces', `${PROSE}\n\n${BLOCK.replace('ai-collab-remember', '{ai-collab-remember}')}`],
  ['with the tag as a key', `${PROSE}\n\n{"ai-collab-remember": ${BODY}}`],
  ['with the tag as a key in a block', `${PROSE}\n\n\`\`\`json\n{"ai-collab-remember": ${BODY}}\n\`\`\``],
  ['with other hyphens', `${PROSE}\n\n${BLOCK.replace('ai-collab-remember', 'ai\u2011collab\u2011remember')}`],
  ['with a sign before the tag that nobody sees', `${PROSE}\n\n${BLOCK.replace('ai-', '\u200bai-')}`],
  ['with the tag in brackets', `${PROSE}\n\n[ai-collab-remember]\n${BODY}`],
  ['in a fence with no name', `${PROSE}\n\n\`\`\`\nai-collab-remember\n${BODY}\n\`\`\``],
  ['in a fence that calls it text', `${PROSE}\n\n\`\`\`text\nai-collab-remember\n${BODY}\n\`\`\``],
  ['as an element in a fence with no name', `${PROSE}\n\n\`\`\`\n<ai-collab-remember>${BODY}</ai-collab-remember>\n\`\`\``],
  ['below a line across the page', `${PROSE}\n\n---\n\n${BLOCK}`],
];
/** Without its tag nobody but the Mac, which knows the question, can tell it from the work itself. */
const UNTAGGED: [name: string, text: string][] = [
  ['in a json block', `${PROSE}\n\n\`\`\`json\n${BODY}\n\`\`\``],
  ['with no fence at all', `${PROSE}\n\n${BODY}`],
];
const NOT_USABLE: [name: string, body: string][] = [
  ['the example of the app', '{"words": "..."}'],
  ['no words', '{"words": ""}'],
  ['nothing', '{}'],
  ['null', '{"words": null}'],
  ['no JSON', '{"words": from now on'],
];

describe('the block of an answer', () => {
  it.each([...FORMS, ...ODD_FORMS, ...UNTAGGED])('is found and taken out %s', (name, text) => {
    const { cleanText, words } = extract(text);
    expect(words).toBe(WORDS);
    expect(cleanText.replaceAll('\r', '')).toBe(name.startsWith('right') ? `${PROSE}\nThat is all.` : PROSE);
  });

  it('counts once when it was written twice, and the later one that can be read', () => {
    const other = BLOCK.replace(WORDS, 'What does the ferry cost?');
    expect(extract(`${PROSE}\n\n${BLOCK}\n\n${other}`)).toEqual({ cleanText: PROSE, words: 'What does the ferry cost?' });
    expect(extract(`${PROSE}\n\n${BLOCK}\n\n\`\`\`ai-collab-remember\n{}\n\`\`\``)).toEqual({ cleanText: PROSE, words: WORDS });
  });

  it.each(NOT_USABLE)('goes away and says nothing when it holds %s', (_, body) => {
    expect(extract(`${PROSE}\n\n\`\`\`ai-collab-remember\n${body}\n\`\`\``)).toEqual({ cleanText: PROSE, words: null });
  });

  it('goes away when the answer stopped in the middle of it', () => {
    const whole = `${PROSE}\n\n${BLOCK}`;
    for (let end = PROSE.length + 9; end <= whole.length; end += 1) {
      const { cleanText, words } = extract(whole.slice(0, end));
      expect(cleanText, whole.slice(PROSE.length, end)).toBe(PROSE);
      expect(words === null || words === WORDS).toBe(true);
    }
  });

  it('leaves no words when an answer is nothing but the block', () => {
    expect(extract(BLOCK)).toEqual({ cleanText: '', words: WORDS });
  });

  it('keeps what stands behind it', () => {
    expect(extract(`Before.\n\n${BLOCK}\n\nBehind it.`)).toEqual({ cleanText: 'Before.\n\nBehind it.', words: WORDS });
  });

  it('is not the same as the work of an answer', () => {
    for (const text of [
      PROSE,
      'The tag `ai-collab-remember` marks a sentence. It is written ```ai-collab-remember``` and stands last.',
      `Here is the JSON:\n\n\`\`\`json\n{"words": "hello"}\n\`\`\``,
      // Words of the question, but not a sentence of it, or with more around them.
      `Here is the JSON:\n\n\`\`\`json\n{"words": "euros"}\n\`\`\``,
      `Here is the JSON:\n\n\`\`\`json\n{"words": "${WORDS}", "count": 5}\n\`\`\``,
      `\`\`\`json\n${BODY}\n\`\`\`\n\nThat is the JSON.`,
      // All there is of an answer is the answer.
      `\`\`\`json\n${BODY}\n\`\`\``,
      `<ai-collab-remember>${BODY}</ai-collab-remember>\n\nis how it would look as an element.`,
      'The tag of it is ai-collab-remember, and in it stands {"words": "hello there"}',
      `{"ai-collab-remember": {"words": "${WORDS}", "count": 5}}`,
      `The settings:\n\n{"home": {"words": "hello there"}, "tag": "ai-collab-remember"}`,
      `The settings:\n\n{"ai-collab-remember": {"words": "hello there"}, "other": 5}`,
      'One part.\n\n---',
      '```ai-collab-plan\n{"goal": "An example of a plan"}\n```',
      '```abap\nWRITE 1.\n```',
      '',
    ]) {
      expect(extract(text)).toEqual({ cleanText: text, words: null });
    }
  });

  it('is written as the app asks for it', () => {
    const example = /```ai-collab-remember\n[^]*?\n```/.exec(REMEMBER_PARAGRAPH)![0];
    expect(extract(`${PROSE}\n\n${example}`)).toEqual({ cleanText: PROSE, words: null });
    expect(extract(`${PROSE}\n\n${example.replace('...', WORDS)}`).words).toBe(WORDS);
  });
});

describe('an answer on the screen', () => {
  it.each(FORMS)('does not show the block %s while it comes in, and then it is gone', (_, text) => {
    const filter = new TrailerFilter();
    let live = '';
    for (const letter of text) {
      live += filter.push(letter);
      expect(shown(live, 'streaming')).not.toMatch(/ai-collab-remember|"words"|From now on/i);
    }
    const { cleanText } = extract(text);
    expect(shown(cleanText)).toBe(cleanText);
    expect(cleanText).not.toMatch(/ai-collab|words|From now on/i);
  });

  it.each(ODD_FORMS)('does not show the words %s while they come in', (_, text) => {
    const filter = new TrailerFilter();
    let live = '';
    for (const letter of text) {
      live += filter.push(letter);
      expect(shown(live, 'streaming')).not.toMatch(/collab.remember|"wor|From now on/i);
    }
  });

  it('shows what was written behind the block while it still comes in', () => {
    expect(shown(`Before.\n\nai-collab-remember\n${BODY}\n\nBehind it.`, 'streaming')).toBe('Before.\n\nBehind it.');
  });

  it('hides nothing once it is finished: what the Mac left in it, the other AIs read as well', () => {
    for (const [, text] of FORMS) expect(shown(text)).toBe(text);
  });

  it('is shown word for word when it has no such block, or is about one', () => {
    for (const text of [
      PROSE,
      `${PROSE}\n\n\`\`\`json\n${BODY}\n\`\`\``,
      '{"goal": "win"}',
      'The tag `ai-collab-remember` marks a sentence.',
      'ai-collab-remember is the tag of a block. {"words": "..."} stands in it.',
      '### ai-collab-remember\n\nThis block marks a sentence.',
      'Its tag:\n\nai-collab-remember',
      `It looks like this:\n\n${BLOCK}\n\nThe app takes it out.`,
      `In a file:\n\n\`\`\`ts\nconst TAG = 'ai-collab-remember';\n\`\`\``,
      '  Two blanks first.\n\n\n\nMany lines.  ',
    ]) {
      expect(shown(text)).toBe(text);
    }
    const about = 'It is called\n`ai-collab-remember`, and "words" stands in it.';
    expect(shown(about, 'streaming')).toBe(about);
  });
});
