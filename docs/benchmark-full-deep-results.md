# Full deep-tier benchmark results, 30 December 2026

These are the results of the full [`npm run bench`](benchmark.md) run with the real Claude, Antigravity, and Grok programs, signed in to their own accounts, on the **Deep** tier. ChatGPT was not in this run.

The [smaller live run from earlier the same day](benchmark-live-results.md) used the Fast tier and 3 tasks per entry. Those numbers stay on that page. The [results from 29 December 2026](benchmark-results.md) used stand-ins for three of the four agents.

## Read this first

This run covered every task of all three suites: 297 tasks, which gave 375 results, because in Side by side (Parallel) mode each agent gets its own row. Of the 375 results, 349 passed, 11 were wrong, 5 had no usable answer, and 10 were errors that are not counted as wrong.

- **Auto did best overall.** It passed all 32 exam questions, all 22 teamwork tasks, and all 3 drawings. On the exam and the drawings, Auto sent every task to Claude (Opus).
- **The exam was close.** Antigravity alone passed 30/30 of the questions it answered, Claude alone 29/32, and Grok alone 29/31. The report says there is no clear difference, because all the 95% intervals overlap.
- **Work It Out (Council) scored low because of its synthesis prompt and a handoff grader interaction, not because the agents failed to solve the tasks.** It passed 30/30 of the exam questions it answered, but scored 0/3 on drawings and 5/8 on teamwork. In all three drawings and one recall task, the agents produced valid drafts in Round 1, but the Council synthesis prompt (`BASE_COUNCIL_SYNTHESIS_PROMPT`) only asks the Moderator for Consensus, Key Disagreements, and a Recommended Action, never for the finished artifact itself. On both handoff tasks, the Moderator recommended one valid Part 1 + Part 2 draft, but its Consensus comparison table listed all three agents' candidate codes, which tripped the whole-body code check in `gradeHandoff`. See [Why Work It Out scored low](#why-work-it-out-scored-low) below.
- **Work Together (Collaborate) passed every task it finished** (drawings 2/2, exam 30/31, teamwork 6/6). Its third drawing (octopus playing a piano) timed out at the default 900 s limit in the full run; on a follow-up rerun of the drawing suite with a 1,800 s timeout, it passed 3/3, finishing the octopus drawing in 1,058.6 s (valid SVG, 266 shapes). It was the slowest mode.

Some limits:

- Everything ran once, on the Deep tier, with two tasks at a time.
- The samples are still modest. A 95% interval for 32 answers is narrower than for 3, but most intervals still overlap.
- Automatic checks on drawings say only whether the file is a valid, self-contained SVG. They do not judge the drawing.
- Tokens are input plus output as each CLI reports them. Some CLIs leave cached input out, so compare tokens only within one provider.
- Estimated cost is the price the CLI reports for the same tokens on a paid API. A subscription is not charged this amount. Antigravity and Grok did not report a cost.

## How it was run

| | |
| --- | --- |
| Date | 30 December 2026 |
| Commit | `4dfed29` (server files unmodified) |
| Seed | `full-dec30` |
| Suites | drawings, exam, teamwork |
| Modes | each agent alone, Auto, Side by side (Parallel), Work It Out (Council), Work Together (Collaborate) |
| Providers | Claude, Antigravity, Grok, each through `cli-oneshot` |
| Models (Deep) | Claude `opus` (Opus 5.6), Antigravity `gemini-4-hydrogen-high`, Grok `grok-4.6` |
| Settings | 1 run, quality deep, 2 tasks at a time, no limit, 900 s timeout per task |
| Tasks | 297 of 297 finished. 375 results. 9 results were marked degraded, all on the two hard code questions where a team member dropped out. |
| Outcomes | 349 passed, 11 wrong, 5 with no usable answer, 10 errors (not counted), 0 skipped |
| Time | Started 2026-12-30T01:25:50.005Z (12:25 PM AEDT), finished 2026-12-30T05:06:59.226Z (4:06 PM AEDT), about 3 h 41 min |
| Model calls | 929 model messages and 22 router calls. The estimate beforehand was 1,033 usual, 2,609 at most. |

```bash
npm run bench -- --providers claude,antigravity,grok --quality deep --seed full-dec30 --yes --out bench-results/full-dec30-deep
```

Passed counts the answers that could be judged. The interval is a 95% Wilson interval for that sample size. Errors such as a reached quota, a timeout, or a missing login are listed but never counted as wrong answers.

The raw files are in [`bench-results/full-dec30-deep/`](../bench-results/full-dec30-deep/): the [generated report](../bench-results/full-dec30-deep/report.md), [results.json](../bench-results/full-dec30-deep/results.json), the [drawing comparison](../bench-results/full-dec30-deep/drawings.html), and the [SVG files](../bench-results/full-dec30-deep/drawings/). The run log is not included, because it only repeats the report and held a local folder path.

## Summary

| Entry | Drawings (valid SVG) | Exam | Teamwork | Median time, drawings | Median time, exam |
| --- | --- | --- | --- | --- | --- |
| Antigravity alone | 3/3 | 30/30 | 4/4 | 33.8 s | 16.7 s |
| Claude alone (Opus) | 3/3 | 29/32 | 4/4 | 65.4 s | 12.8 s |
| Grok alone (4.6) | 3/3 | 29/31 | 4/4 | 38.7 s | 34.5 s |
| Auto | 3/3 | 32/32 | 22/22 | 60.3 s | 17.7 s |
| Side by side: Antigravity | 3/3 | 29/30 | 4/4 | 48.6 s | 16.9 s |
| Side by side: Claude (Opus) | 3/3 | 31/32 | 4/4 | 55.2 s | 14.1 s |
| Side by side: Grok (4.6) | 3/3 | 29/31 | 4/4 | 31.9 s | 30.8 s |
| Work It Out (Council) | 0/3 | 30/30 | 5/8 | 224.9 s | 81.8 s |
| Work Together (Collaborate) | 2/2 | 30/31 | 6/6 | 468.1 s | 132.2 s |

Denominators leave out errors, which are not counted. Auto's 22 teamwork tasks include 18 checks of how Auto routes a prompt, which the other entries do not take, so its teamwork count is not directly comparable with theirs.

## Drawings

"An SVG of a pelican riding a bicycle" and two similar prompts. Automatic checks only say whether the file is a valid, self-contained SVG.

[See all drawings side by side](../bench-results/full-dec30-deep/drawings.html).

| Entry | Valid file | 95% interval | Not valid | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 33.8 s | 1.0 | 26565 | not reported |
| Claude alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 65.4 s | 1.0 | 5022 | 0.64 |
| Grok alone | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 38.7 s | 1.0 | 14972 | not reported |
| Auto | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 60.3 s | 1.0 | 5148 | 0.61 |
| Side by side: Antigravity | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 48.6 s | 1.0 | 23628 | not reported |
| Side by side: Claude | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 55.2 s | 1.0 | 5045 | 0.70 |
| Side by side: Grok | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 31.9 s | 1.0 | 10319 | not reported |
| Work It Out | 0/3 (0%) | 0% to 56% | 0 | 3 | 0 | 0 | 224.9 s | 7.0 | 157855 | 2.40 |
| Work Together | 2/2 (100%) | 34% to 100% | 0 | 0 | 1 | 0 | 468.1 s | 8.0 | 174242 | 3.97 |

Auto sent each drawing to Claude (Opus). Work It Out produced no drawing files. In all three cases its final reply compared the drafts and recommended one, but it did not include the SVG itself.

| Task | Entry | Why |
| --- | --- | --- |
| pelican-bicycle | Work It Out | No complete `<svg>` in the reply |
| hedgehog-kite | Work It Out | No complete `<svg>` in the reply |
| octopus-piano | Work It Out | No complete `<svg>` in the reply |

Not counted in the original run: 1 x Work Together, error `BENCH_TIMEOUT`, no result within 900 seconds (octopus playing a piano; 11 model messages were already in flight when the 900 s timer aborted the run).

**Rerun (1,800 s timeout):** Re-running Work Together on the drawing suite with the same providers, Deep tier, seed `full-dec30`, and `--timeout 1800` (`npm run bench -- --suite pelican --modes collaborate --providers claude,antigravity,grok --quality deep --seed full-dec30 --concurrency 2 --timeout 1800 --yes`, 2026-12-30T06:07:46.894Z to 2026-12-30T06:31:45.286Z / 5:07 PM to 5:31 PM AEDT) passed **3/3 (100%)** with median time **546.2 s** and 8.0 model messages per task:

- `drawing-1-pelican-bicycle`: pass, Valid SVG, 97 shapes, 546.2 s, 8 model messages
- `drawing-1-hedgehog-kite`: pass, Valid SVG, 101 shapes, 375.7 s, 8 model messages
- `drawing-1-octopus-piano`: pass, Valid SVG, 266 shapes, 1,058.6 s (17 m 39 s), 8 model messages ([SVG file](../bench-results/full-dec30-deep/drawings/collaborate-drawing-1-octopus-piano.svg))

The rerun report and raw JSON are saved alongside the original run in [`rerun-collaborate-drawings-report.md`](../bench-results/full-dec30-deep/rerun-collaborate-drawings-report.md) and [`rerun-collaborate-drawings-results.json`](../bench-results/full-dec30-deep/rerun-collaborate-drawings-results.json).

## Exam

All 32 generated questions, with computed answers, across eight categories and three levels. An answer counts only when the last `ANSWER:` line matches exactly.

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors | Skipped | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 30/30 (100%) | 89% to 100% | 0 | 0 | 2 | 0 | 16.7 s | 1.0 | 21604 | not reported |
| Claude alone | 29/32 (91%) | 76% to 97% | 3 | 0 | 0 | 0 | 12.8 s | 1.0 | 1756 | 2.78 |
| Grok alone | 29/31 (94%) | 79% to 98% | 2 | 0 | 1 | 0 | 34.5 s | 1.0 | 13436 | not reported |
| Auto | 32/32 (100%) | 89% to 100% | 0 | 0 | 0 | 0 | 17.7 s | 1.0 | 1769 | 2.35 |
| Side by side: Antigravity | 29/30 (97%) | 83% to 99% | 1 | 0 | 2 | 0 | 16.9 s | 1.0 | 21397 | not reported |
| Side by side: Claude | 31/32 (97%) | 84% to 99% | 1 | 0 | 0 | 0 | 14.1 s | 1.0 | 1760 | 2.59 |
| Side by side: Grok | 29/31 (94%) | 79% to 98% | 2 | 0 | 1 | 0 | 30.8 s | 1.0 | 11850 | not reported |
| Work It Out | 30/30 (100%) | 89% to 100% | 0 | 0 | 2 | 0 | 81.8 s | 7.0 | 75783 | 7.70 |
| Work Together | 30/31 (97%) | 84% to 99% | 0 | 1 | 1 | 0 | 132.2 s | 6.9 | 95542 | 15.11 |

| Entry | Level 1 | Level 2 | Level 3 |
| --- | --- | --- | --- |
| Antigravity alone | 8/8 | 8/8 | 14/14 |
| Claude alone | 8/8 | 8/8 | 13/16 |
| Grok alone | 8/8 | 8/8 | 13/15 |
| Auto | 8/8 | 8/8 | 16/16 |
| Side by side: Antigravity | 8/8 | 8/8 | 13/14 |
| Side by side: Claude | 8/8 | 8/8 | 15/16 |
| Side by side: Grok | 8/8 | 8/8 | 13/15 |
| Work It Out | 8/8 | 8/8 | 14/14 |
| Work Together | 8/8 | 8/8 | 14/15 |

| Entry | arithmetic | code | constraints | dates | letters | logic | tracking | units |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Antigravity alone | 4/4 | 2/2 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| Claude alone | 4/4 | 4/4 | 3/4 | 4/4 | 3/4 | 4/4 | 4/4 | 3/4 |
| Grok alone | 4/4 | 2/3 | 3/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| Auto | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| Side by side: Antigravity | 4/4 | 2/2 | 4/4 | 4/4 | 3/4 | 4/4 | 4/4 | 4/4 |
| Side by side: Claude | 4/4 | 4/4 | 3/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| Side by side: Grok | 3/4 | 3/3 | 3/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| Work It Out | 4/4 | 2/2 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| Work Together | 4/4 | 3/3 | 4/4 | 4/4 | 3/4 | 4/4 | 4/4 | 4/4 |

No clear difference: all the 95% intervals overlap.

Auto sent all 32 exam questions to Claude (Opus).

How teams worked: 3 x Work Together were judged although the plan gave work to only part of the team.

Not passed:

| Task | Entry | What was tested | Why |
| --- | --- | --- | --- |
| exam-1-03-letters-l3 | Claude alone | letters, level 3 | Wrong answer |
| exam-1-03-letters-l3 | Side by side: Antigravity | letters, level 3 | Wrong answer |
| exam-1-14-code-l3 | Grok alone | code, level 3 | Wrong answer |
| exam-1-16-constraints-l3 | Grok alone | constraints, level 3 | Wrong answer |
| exam-1-16-constraints-l3 | Side by side: Grok | constraints, level 3 | Wrong answer |
| exam-1-17-arithmetic-l3 | Side by side: Grok | arithmetic, level 3 | Wrong answer |
| exam-1-19-letters-l3 | Work Together | letters, level 3 | No "ANSWER:" line in the reply |
| exam-1-23-units-l3 | Claude alone | units, level 3 | Wrong answer |
| exam-1-32-constraints-l3 | Claude alone | constraints, level 3 | Wrong answer |
| exam-1-32-constraints-l3 | Side by side: Claude | constraints, level 3 | Wrong answer |

The expected and given answers are in the [generated report](../bench-results/full-dec30-deep/report.md).

## Teamwork

Each check measures something different, so they are never added up.

| Check | Entry | Passed | 95% interval | Median time | Model messages per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- |
| Keeps a correction sent while the team is working | Work It Out | 2/2 | 34% to 100% | 77.7 s | 7.0 | 0.30 |
| | Work Together | 2/2 | 34% to 100% | 62.0 s | 5.5 | 0.28 |
| Auto keeps an everyday prompt with one model | Auto | 10/10 | 72% to 100% | 0.2 s | 1.0 | not reported |
| Auto starts a team when asked for one | Auto | 8/8 | 68% to 100% | 3.3 s | 2.1 | 0.01 |
| Remembers a detail from the middle of a long reply | Antigravity alone | 2/2 | 34% to 100% | 31.4 s | 2.0 | not reported |
| | Claude alone | 2/2 | 34% to 100% | 56.0 s | 2.0 | 0.24 |
| | Grok alone | 2/2 | 34% to 100% | 47.0 s | 2.0 | not reported |
| | Auto | 2/2 | 34% to 100% | 49.4 s | 2.0 | 0.19 |
| | Side by side: Antigravity | 2/2 | 34% to 100% | 28.7 s | 2.0 | not reported |
| | Side by side: Claude | 2/2 | 34% to 100% | 55.6 s | 2.0 | 0.30 |
| | Side by side: Grok | 2/2 | 34% to 100% | 44.3 s | 2.0 | not reported |
| | Work It Out | 1/2 | 9% to 91% | 164.5 s | 10.5 | 1.00 |
| | Work Together | 2/2 | 34% to 100% | 228.3 s | 13.0 | 1.34 |
| Second part uses what the first part produced | Antigravity alone | 2/2 | 34% to 100% | 13.5 s | 1.0 | not reported |
| | Claude alone | 2/2 | 34% to 100% | 10.5 s | 1.0 | 0.05 |
| | Grok alone | 2/2 | 34% to 100% | 20.0 s | 1.0 | not reported |
| | Auto | 2/2 | 34% to 100% | 12.0 s | 1.0 | 0.04 |
| | Side by side: Antigravity | 2/2 | 34% to 100% | 12.5 s | 1.0 | not reported |
| | Side by side: Claude | 2/2 | 34% to 100% | 10.5 s | 1.0 | 0.04 |
| | Side by side: Grok | 2/2 | 34% to 100% | 19.3 s | 1.0 | not reported |
| | Work It Out | 0/2 | 0% to 66% | 86.7 s | 7.0 | 0.45 |
| | Work Together | 2/2 | 34% to 100% | 93.9 s | 7.0 | 0.42 |
| +1 Round keeps what was settled before | Work It Out | 2/2 | 34% to 100% | 145.8 s | 11.0 | 0.85 |

No teamwork task recorded an error. The full tables, with token counts, are in the [generated report](../bench-results/full-dec30-deep/report.md).

Not passed:

| Task | Entry | What was tested | Why |
| --- | --- | --- | --- |
| teamwork-1-handoff-1 | Work It Out | name and announce a repair workshop | The parts use different codes: VR1847, KT4827, FX4829 |
| teamwork-1-recall-2 | Work It Out | register of mountain huts | The first reply did not contain the register it was asked for |
| teamwork-1-handoff-2 | Work It Out | name and announce a night market | The parts use different codes: ML4829, NM4827, LX4827 |

## Why Work It Out scored low

Inspection of the stored synthesis replies and the orchestrator/benchmark code shows that Work It Out's 0/3 drawing score and 5/8 teamwork score were not caused by agents failing to solve the prompts:

1. **Missing deliverables on all 3 drawings and `teamwork-1-recall-2` (prompt design issue).** In Round 1 all three agents produced full SVGs (for the drawings) and valid 60-line registers (for `teamwork-1-recall-2`), and cross-critiqued them in Round 2. In the final synthesis step (`src/server/orchestrator/engine.ts:3480-3504`), `BASE_COUNCIL_SYNTHESIS_PROMPT` (`src/server/orchestrator/prompts.ts:88-92`) instructs the Moderator only to write a Markdown synthesis with *(1) Consensus*, *(2) Key Disagreements*, and *(3) Recommended Action* — unlike Work Together's convergence prompt (`prompts.ts:193`), it never asks the Moderator to emit the finished deliverable itself. The benchmark's `readTurn()` (`bench/conversation.ts:114-116`) grades the final `synthesis` message, which recommended a peer's draft without including the `<svg>` block or the 60-line register.
2. **False failures on `teamwork-1-handoff-1` and `teamwork-1-handoff-2` (prompt + grader interaction).** In both handoff tasks, the Moderator did include a single, internally consistent Part 1, Part 2, and `ANSWER:` line (`Velmendra / VR1847` and `LUMIVORA / LX4827`) under Recommended Action. However, its Consensus section also included a comparison table listing all three agents' candidate codes (`VR1847, KT4827, FX4829` and `ML4829, NM4827, LX4827`). Because `gradeHandoff()` (`bench/teamwork.ts:174`) scans the entire reply body for `/[A-Z]{2}\d{4}/g`, the comparison table tripped the multi-code failure check.

Both were changed after this run: `BASE_COUNCIL_SYNTHESIS_PROMPT` now asks for the finished work first, whole and in the form the user asked for, and `gradeHandoff()` looks only at the two parts of the answer. The run has not been repeated, so the scores on this page are the original ones.

## Errors (not counted)

10 results were errors. They are not counted as wrong answers, so they are left out of the pass rates above.

| Entry | Count | What happened |
| --- | --- | --- |
| Antigravity alone | 2 | `CLI_TIMEOUT_STALL`: Antigravity was stopped because it sent nothing for 2 minutes (exam-1-14-code-l3, exam-1-30-code-l3) |
| Side by side: Antigravity | 2 | `CLI_TIMEOUT_STALL`: same two code questions |
| Work It Out | 2 | `TEAM_INCOMPLETE`: Antigravity was stopped because it sent nothing for 2 minutes, on the same two code questions |
| Work Together | 1 | `TEAM_INCOMPLETE`: Antigravity was stopped because it sent nothing for 2 minutes (exam-1-30-code-l3) |
| Grok alone | 1 | `CLI_EXIT_NONZERO`: Grok stopped the turn because the model got stuck in a repeating response pattern (exam-1-30-code-l3) |
| Side by side: Grok | 1 | `CLI_EXIT_NONZERO`: same looping stop (exam-1-30-code-l3) |
| Work Together | 1 | `BENCH_TIMEOUT`: no result within 900 seconds (drawing-1-octopus-piano); passed in 1,058.6 s (266 shapes) on 1,800 s rerun |

Seven of the ten are on two hard level 3 code questions, exam-1-14 and exam-1-30. Because those questions dropped out for Antigravity, its exam score of 30/30 is over the 30 questions it answered, not all 32. Since this run Antigravity may be silent for 6 minutes instead of 2 before it is stopped.

## Run it yourself

The command is above. The [benchmark guide](benchmark.md) explains the options, the report, and how to compare two versions.
