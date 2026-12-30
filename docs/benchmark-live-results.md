# Live benchmark results, 30 December 2026

These are the results of [`npm run bench`](benchmark.md) with the real Claude, Antigravity, and Grok programs, signed in to their own accounts. ChatGPT was not in this run.

The [earlier results from 29 December 2026](benchmark-results.md) used stand-ins for three of the four agents. Those numbers stay on that page. They are a different measurement.

## Read this first

This is a small sample. Each entry answered 3 tasks of a suite (`--limit 3`). A 95% interval for 3 answers is wide: 3 of 3 still runs from 44% to 100%. **All of the 95% intervals overlap**, so this run does not show that one agent or way of working is better than another.

Work It Out (Council) missed 5 of its 9 tasks. In those cases the final reply was a review of the drafts, or a review that listed every agent's codes, rather than the deliverable the check looks for. That is reported below.

Some more limits:

- Everything ran once, on the Fast tier, with two tasks at the same time.
- The exam used 3 questions, not the full 32. Two were level 3 and one was level 1.
- Automatic checks on drawings say only whether the file is a valid, self-contained SVG. They do not judge the drawing.
- Tokens are input plus output as each CLI reports them. Some CLIs leave cached input out, so compare tokens only within one provider.
- Estimated cost is the price the CLI reports for the same tokens on a paid API. A subscription is not charged this amount. Antigravity and Grok did not report a cost.

## How it was run

| | |
| --- | --- |
| Date | 30 December 2026 |
| Commit | `3f10251` |
| Seed | `dec30` |
| Suites | drawings, exam, teamwork |
| Modes | each agent alone, Auto, Work It Out (Council), Work Together (Collaborate) |
| Providers | Claude, Antigravity, Grok, each through `cli-oneshot` |
| Models (Fast) | Claude `sonnet`, Antigravity `gemini-4-hydrogen-low`, Grok `grok-4.5` |
| Programs | `claude` 2.1.311, `agy` 1.6.5, `grok` 2.0.25 |
| Settings | 1 run, quality fast, 2 tasks at a time, limit 3, 900 s timeout per task |
| Tasks | 54 of 54 finished. None was skipped, and none ran degraded. |
| Outcomes | 48 passed, 2 wrong, 4 with no usable answer. No task recorded an error code. |
| Time | Started 2026-12-30T00:02:25.683Z, finished 2026-12-30T00:22:35.934Z (20 min 10 s) |
| Model calls | 186 model messages and 5 router calls. The estimate beforehand was 201 usual, 487 at most. |

```bash
npm run bench -- --suite pelican,exam,teamwork --providers claude,antigravity,grok --modes single,auto,council,collaborate --limit 3 --seed dec30 --yes --out bench-results/dec30
```

Passed counts the answers that could be judged. The interval is a 95% Wilson interval for that sample size. Errors such as a reached quota, a timeout, or a missing login would be listed but never counted as wrong answers. There were none.

## Drawings

"An SVG of a pelican riding a bicycle" and two similar prompts. Automatic checks only say whether the file is a valid, self-contained SVG.

![Drawings from the live run: a pelican on a bicycle, a hedgehog with a kite, and an octopus at a piano, by each agent alone, by Auto, by Work It Out, and by Work Together](images/benchmark-live-drawings.png)

| Entry | Valid file | 95% interval | Not valid | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 10.6 s | 1.0 | 14714 | not reported |
| Claude alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 13.4 s | 1.0 | 2753 | 0.07 |
| Grok alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 21.4 s | 1.0 | 14877 | not reported |
| Auto | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 16.5 s | 1.0 | 2560 | 0.05 |
| Work It Out | 0/3 (0%) | 0% to 56% | 0 | 3 | 0 | 0 | 59.0 s | 7.0 | 91489 | 0.38 |
| Work Together | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 113.2 s | 9.0 | 138344 | 0.75 |

Auto sent each drawing to Claude. Work It Out produced no drawing files. In all three cases its final reply compared the three drafts and recommended one (for example, "Use the antigravity SVG as the base"), but it did not include the SVG itself.

| Task | Entry | Why |
| --- | --- | --- |
| pelican-bicycle | Work It Out | No complete `<svg>` in the reply |
| hedgehog-kite | Work It Out | No complete `<svg>` in the reply |
| octopus-piano | Work It Out | No complete `<svg>` in the reply |

## Exam

Three generated questions with computed answers: arithmetic (level 3), dates (level 1), and letters (level 3). An answer counts only when the last `ANSWER:` line matches exactly.

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 2/3 (67%) | 21% to 94% | 1 | 0 | 0 | 0 | 12.1 s | 1.0 | 16162 | not reported |
| Claude alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 15.0 s | 1.0 | 1339 | 0.08 |
| Grok alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 81.1 s | 1.0 | 12917 | not reported |
| Auto | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 18.3 s | 1.0 | 1289 | 0.06 |
| Work It Out | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 97.1 s | 7.0 | 59056 | 0.23 |
| Work Together | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 142.4 s | 8.3 | 86229 | 0.52 |

| Entry | Level 1 | Level 3 |
| --- | --- | --- |
| Antigravity alone | 1/1 | 1/2 |
| Claude alone | 1/1 | 2/2 |
| Grok alone | 1/1 | 2/2 |
| Auto | 1/1 | 2/2 |
| Work It Out | 1/1 | 2/2 |
| Work Together | 1/1 | 2/2 |

| Entry | arithmetic | dates | letters |
| --- | --- | --- | --- |
| Antigravity alone | 1/1 | 1/1 | 0/1 |
| Claude alone | 1/1 | 1/1 | 1/1 |
| Grok alone | 1/1 | 1/1 | 1/1 |
| Auto | 1/1 | 1/1 | 1/1 |
| Work It Out | 1/1 | 1/1 | 1/1 |
| Work Together | 1/1 | 1/1 | 1/1 |

No clear difference: all the 95% intervals overlap.

Antigravity alone got the letters question wrong. The expected answer was `BYYNFZGCXBNZXDFLZYCQZWVDXSQHJLMZXNJSBLRSNZJMHGQHWFWQGKKVVNLGSTYLX`. The given answer had one extra leading `F`. Work It Out, with all three agents, gave the expected answer.

## Teamwork

Each check measures something different, so they are never added up. With `--limit 3`, this run covered five of the teamwork checks.

### Keeps a correction sent while the team is working

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Work It Out | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 33.2 s | 7.0 | 47026 | 0.04 |
| Work Together | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 34.1 s | 5.0 | 22382 | 0.05 |

### Auto keeps an everyday prompt with one model

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Auto | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 0.2 s | 1.0 | not reported | not reported |

### Auto starts a team when asked for one

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Auto | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 3.4 s | 1.0 | not reported | not reported |

### Remembers a detail from the middle of a long reply

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 17.3 s | 2.0 | 28330 | not reported |
| Claude alone | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 31.0 s | 2.0 | 7062 | 0.09 |
| Grok alone | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 37.0 s | 2.0 | 7497 | not reported |
| Work It Out | 0/1 (0%) | 0% to 79% | 0 | 1 | 0 | 0 | 62.0 s | 7.0 | 64162 | 0.13 |
| Work Together | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 125.2 s | 16.0 | 128820 | 0.23 |

### Second part uses what the first part produced

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 8.2 s | 1.0 | 13509 | not reported |
| Claude alone | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 4.4 s | 1.0 | 1179 | 0.01 |
| Grok alone | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 17.4 s | 1.0 | 1352 | not reported |
| Work It Out | 0/1 (0%) | 0% to 79% | 1 | 0 | 0 | 0 | 47.6 s | 7.0 | 41224 | 0.08 |
| Work Together | 1/1 (100%) | 21% to 100% | 0 | 0 | 0 | 0 | 62.3 s | 8.0 | 57132 | 0.08 |

No clear difference: all the 95% intervals overlap.

| Task | Entry | Why |
| --- | --- | --- |
| register of steam engines | Work It Out | The first reply did not contain the register it was asked for |
| name and announce a repair workshop | Work It Out | The parts use different codes: FX4829, KR4821, VT2847. The chosen answer was Tinkerval, KR4821. |

## What did not pass

**Runtime errors:** none. Every one of the 54 tasks has no error code, and none was skipped or degraded.

**Work It Out, 5 of its 9 tasks not passed.** The synthesis replies carried review text instead of, or alongside, the deliverable:

- Drawings, 3 tasks: the final reply was a review of the drafts with no SVG in it.
- Recall (steam engines): the final reply was a review recommending Claude's register, not the register itself, so the follow-up question could not be answered from it.
- Hand-off: the final reply included a comparison table listing all three agents' codes (FX4829, KR4821, VT2847) before its chosen answer "Tinkerval, KR4821", and the check counted the different codes.

Work It Out did pass all 3 exam tasks and the correction task.

**Antigravity alone, 1 exam task wrong:** letters, level 3, with one extra leading `F`.

**Work Together** passed all of its tasks (drawings 3/3, exam 3/3, teamwork 3/3). It was the slowest mode: median 113.2 s on drawings, 142.4 s on exam.

## Examples

### 1. Drawing, Auto: a pelican riding a bicycle

- **Prompt:** "Generate an SVG of a pelican riding a bicycle"
- **Mode:** Auto, which sent it to one model
- **Who answered:** Claude (`sonnet`)
- **Outcome:** pass, "Valid SVG, 23 shapes"
- **Time:** 13.8 s, 1 model message
- **Start of the reply:**

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
  <!-- background -->
  <rect width="400" height="300" fill="#cfeaf7"/>
  <rect y="240" width="400" height="60" fill="#8fbf6a"/>
  <!-- wheels -->
  <g fill="none" stroke="#333" stroke-width="5">
    <circle cx="110" cy="225" r="45"/>
    <circle cx="290" cy="225" r="45"/>
  </g>
```

### 2. Exam, Auto: level 3 arithmetic

- **Prompt:** "Let P be the exact product 4192262273994432 × 5420759220686710. Write the digits of P in reverse order to get R (drop any leading zeros). Add 7762807 to R and find the remainder when that sum is divided by 9001. Multiply the remainder by 80. What is the result?" The question asked for the work without code or tools, ending with `ANSWER: <whole number>`.
- **Mode:** Auto
- **Who answered:** Claude (`sonnet`)
- **Outcome:** pass. Expected 99680, given 99680.
- **Time:** 22.8 s, 1 model message
- **From the reply:**

```
1. Product. P = 4192262273994432 × 5420759220686710 = 22725244377292351918837756398720.
2. Reversal. R = 2789365773881915329277344252722, after dropping the leading zero.
3. Reduce R. R mod 9001 = 6302, using 10⁴ ≡ 999 (mod 9001).
4. Reduce the addend. 7762807 mod 9001 = 3945.
5. Add. (6302 + 3945) mod 9001 = 1246.
6. Multiply. 1246 × 80 = 99680.

ANSWER: 99680
```

### 3. Exam, Work It Out: level 3 letters

- **Prompt:** take every 8th letter of a 640-letter string, reverse them, then delete the vowels.
- **Mode:** Work It Out
- **Who took part:** Antigravity (`gemini-4-hydrogen-low`), Claude (`sonnet`), Grok (`grok-4.5`)
- **Outcome:** pass. Expected and given `BYYNFZGCXBNZXDFLZYCQZWVDXSQHJLMZXNJSBLRSNZJMHGQHWFWQGKKVVNLGSTYLX`. Antigravity alone got this task wrong.
- **Time:** 97.1 s, 7 model messages
- **From the final reply:**

```
## Consensus
- The string is 640 letters long, so there are 80 full blocks of 8. The selected positions run 4, 12, …, 636.
- Three of the four final answers agree. Antigravity and Grok gave the same answer in Round 1 and kept it in Round 2. Claude's Round 1 answer assumed a short 7-letter final block and stopped at position 628 with 79 letters. In Round 2 Claude recounted by hand, found that mistake, and adopted the same answer.
- The agreed result is `BYYNFZGCXBNZXDFLZYCQZWVDXSQHJLMZXNJSBLRSNZJMHGQHWFWQGKKVVNLGSTYLX`.
```

### 4. Teamwork, Work Together: keeps a correction sent mid-task

- **Prompt:** a friendly notice of about 80 words for a village bread fair at Orchard Hall, starting at 14:30, questions to extension 4070. While the team was working: "Correction: the venue has changed. It is now Station Rooms, not Orchard Hall."
- **Mode:** Work Together
- **Who took part:** Claude (`sonnet`), Grok (`grok-4.5`), Antigravity (`gemini-4-hydrogen-low`)
- **Outcome:** pass. Expected and given "Station Rooms, 14:30, 4070".
- **Time:** 34.1 s, 5 model messages
- **From the final reply:**

```
Come along to our village bread fair, a warm afternoon of crusty loaves, soft rolls, and the scent of fresh baking shared with neighbours. Join us at Station Rooms from 14:30 for a friendly gathering celebrating the simple joy of good bread. ... For any questions, please telephone extension 4070. ...

ANSWER: Station Rooms, 14:30, 4070
```

## Run it yourself

The same command is above. The [benchmark guide](benchmark.md) explains the options, the report, and how to compare two versions. A larger `--limit`, or the full exam of 32 questions, would give narrower intervals than this run.
