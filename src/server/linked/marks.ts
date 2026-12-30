import type { AnswerPart } from './stream.js';

/**
 * Marks such as `<|im_end|>` steer a model. A server that finds one in a text takes it for its own, and then the question
 * ends there or goes on as if somebody else had written it. Few servers say which ones they know, so these are the ones
 * of all models that are widely used.
 */
const WITH_BARS = String.raw`[|｜][^\s|｜<>]|[^\s\u200b|｜<>[\]]{1,60}[|｜]>`;
const NAMES = [
  // Beginning, end and holes of a text.
  's|bos|eos|eod|eop|sop|unk|pad|mask|PAD|UNK|CLS|SEP|EOT|PRE|SUF|MID|[A-Z]+_TOKEN|fim[_-][a-z]+|(?:start|end)_of_[a-z_]+',
  // Thoughts, tools and pictures.
  'think|(?:tool|function)_(?:calls?|responses?|results?|outputs?)|(?:start|end)_function_[a-z]+|arg_(?:key|value)|escape',
  'image|IMG_CONTEXT|image_soft_token|__media__',
].join('|');
const IN_BRACKETS = [
  'INST|SYSTEM_PROMPT|MODEL_SETTINGS|AVAILABLE_TOOLS|TOOL_[A-Z]+|ARGS|CALL_ID|THINK|PREFIX|MIDDLE|SUFFIX|(?:BEGIN_)?AUDIO|IMG(?:_[A-Z]+)?',
  String.raw`img-\d+|[gs]?MASK|CLS|SEP|UNK|BOS|EOS|EOT|PAD\d*|UNUSED_TOKEN_\d+|\|[a-z_]+\|`,
].join('|');
const OPENINGS = new RegExp(String.raw`<(?=${WITH_BARS}|/?(?:${NAMES})>|</?SYS>>)|\[(?=/?(?:${IN_BRACKETS})\])`, 'g');

/** Nobody sees it, and with it behind their first sign the marks are none any more. */
const UNSEEN = '\u200b';

/** The same text for whoever reads it, with nothing in it that a server takes for a mark of its own. */
export const withoutPower = (text: string): string => text.replace(OPENINGS, `$&${UNSEEN}`);
export const hasPower = (text: string): boolean => text.search(OPENINGS) >= 0;

/** Takes out of an answer that comes in pieces what `withoutPower` wrote into the question. */
export class AsWritten {
  /** The sign before the next piece, when one that nobody sees can follow. */
  private readonly before: Record<AnswerPart['kind'], string> = { text: '', thinking: '' };

  read(kind: AnswerPart['kind'], piece: string): string {
    const before = this.before[kind];
    const text = (before + piece).replaceAll(`<${UNSEEN}`, '<').replaceAll(`[${UNSEEN}`, '[');
    this.before[kind] = /[<[]$/.test(text) ? text.at(-1)! : '';
    return text.slice(before.length);
  }
}
