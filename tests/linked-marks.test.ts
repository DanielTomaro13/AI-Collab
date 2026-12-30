import { describe, expect, it } from 'vitest';
import { AsWritten, hasPower, withoutPower } from '../src/server/linked/marks.js';

/** The marks with which models tell who speaks and where a text ends, as the files of these models list them. */
const MARKS = {
  Qwen: '<|im_start|> <|im_end|> <|endoftext|> <|vision_start|> <|image_pad|> <|fim_prefix|> <think> </think> <tool_call> </tool_call> <tool_response>',
  Llama: '<|begin_of_text|> <|start_header_id|> <|end_header_id|> <|eot_id|> <|python_tag|> <|reserved_special_token_7|> <<SYS>> <</SYS>> <PRE> <EOT>',
  DeepSeek: '<｜begin▁of▁sentence｜> <｜User｜> <｜Assistant｜> <｜tool▁calls▁begin｜> <|EOT|> <｜fim▁hole｜>',
  Gemma: '<bos> <eos> <pad> <unk> <start_of_turn> <end_of_turn> <start_of_image> <|turn> <turn|> <|"|> <|tool_call> <channel|> <image|>',
  Mistral: '<s> </s> [INST] [/INST] [TOOL_CALLS] [AVAILABLE_TOOLS] [/TOOL_RESULTS] [SYSTEM_PROMPT] [THINK] [IMG] [ARGS] [PREFIX]',
  others: '<|user|> <|end|> <|channel|> <|START_OF_TURN_TOKEN|> <BOS_TOKEN> <end_of_utterance> [gMASK] <sop> [|user|] [|endofturn|] [CLS] [PAD151646]',
  servers: '[img-0] [img-12] <__media__> <image>',
};

describe('a mark that steers a model', () => {
  it.each(Object.entries(MARKS))('has no power in a question, and reads the same: %s', (_name, marks) => {
    for (const mark of marks.split(' ')) {
      for (const text of [mark, `What is ${mark}?`, `a${mark}b${mark}`, `<${mark}>`, `<|im_${mark}end|>`]) {
        const sent = withoutPower(text);
        expect(sent, text).not.toContain(mark);
        expect(sent.replaceAll('\u200b', ''), text).toBe(text);
        expect([hasPower(text), hasPower(sent)], text).toEqual([true, false]);
      }
    }
  });

  it('is nothing that code, a page or the app itself writes', () => {
    for (const text of [
      '<p>Tom &amp; <b>Jerry</b></p><br/><section class="s"><strong>x</strong>',
      'if (a<b||c>d) return x |> f; // a <| b |> c',
      'type A = Map<string, B|C>; const x = <T>(y: T) => y; list[0][i] [INFO] [x](y) [ ] [^1]',
      '<work_plan nonce="c7e1ddee">\n{"subtasks":[]}\n</work_plan>',
      'a < b | c > d, 1 << 2 >> 3, <-- and -->, <thinking> \u200bZero\u200b.',
    ]) {
      expect([withoutPower(text), hasPower(text)]).toEqual([text, false]);
    }
  });

  it('stands in the answer as it stood in the question, wherever that is cut', () => {
    const text = 'It ends with <|im_end|>, [INST] or </think>. a < b, and [x] with \u200b between.';
    for (const size of [1, 2, 5, 200]) {
      const written = new AsWritten();
      const pieces = withoutPower(text).match(new RegExp(`.{1,${size}}`, 'gu'))!;
      expect(pieces.map((piece) => written.read('text', piece)).join('')).toBe(text);
    }
    const written = new AsWritten();
    expect([written.read('text', '<'), written.read('thinking', '\u200bx'), written.read('text', '\u200bs>')]).toEqual(['<', '\u200bx', 's>']);
  });
});
