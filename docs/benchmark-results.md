# Benchmark results, December 2026

These are the results of [`npm run bench`](benchmark.md) for the version before the December 2026 orchestration changes (commit `aedbe70`) and the version with them.

## Read this first

**Only the Claude seat ran its own subscription.** Grok and Antigravity were not signed in on the test machine, so other Claude models sat in those two seats and answered in the output format of those CLIs:

| Seat | Who answered |
| --- | --- |
| Claude | Claude, Fast tier, through the app's normal adapter |
| Grok | Stand-in: a small Claude model |
| Antigravity | Stand-in: a large Claude model |

So the numbers show how well the **app** passes work between three different models. They say nothing about how good Grok or Gemini models are. For that, run the benchmark on a computer where all three CLIs are signed in.

Some more limits:

- The old version cannot read the output of the current Grok CLI. The stand-in also sent the older format, so the old version looks better here than it was in daily use.
- The groups are small (2 to 24 answers each). A large change such as 0 of 12 to 12 of 12 is clear; a small one, such as 3 of 4 to 4 of 4, is not.
- Everything ran on the Fast tier, on Linux, with two seeds for the first table and one for the rest.
- The Council, side-by-side and one-model checks were measured just before the last two fixes listed below, which do not change those modes. Collaborate and Auto were measured with every fix in place.

## Does teamwork work? Before and after

| Check | Mode | Before | After |
| --- | --- | --- | --- |
| Remembers a detail from the middle of a long earlier reply | One model | 0/12 | **12/12** |
| | Side by side | 0/12 | **12/12** |
| | Council | 0/4 | **4/4** |
| | Collaborate | 0/4 | **4/4** |
| Keeps a correction sent while the team is working | Council | 2/4 | **4/4** |
| | Collaborate | 0/4 | **4/4** |
| Second part uses what the first part produced | One model | 12/12 | 12/12 |
| | Side by side | 12/12 | 12/12 |
| | Council | 4/4 | 4/4 |
| | Collaborate | 0/4 | **4/4** |
| +1 Round keeps what was settled before | Council | 3/4 | 4/4 |
| **All of the above** | | **33/76** | **76/76** |

| Auto mode | Before | After |
| --- | --- | --- |
| Prompt went to one model or to a team, as it should | 6/18 | **18/18** |
| Everyday prompts that started a team by mistake | 7 | 0 |
| Requests for a team that got one model | 5 | 0 |

Collaborate also got faster: the middle time per task fell from 47 to 26 seconds, with about 9 model messages instead of 11.

The benchmark found four problems in the new version while it was being built. They are fixed, and the affected checks were run again:

- The planner chose one model every time, even when a team was asked for.
- In a follow-up to side-by-side answers, agents could take another agent's reply for their own.
- An agent that had written everything was also the only one to review it.
- The Auto classifier had 1.8 seconds to answer but needed about 2.6 through a CLI, so it never did. The limit is now 8 seconds (`ROUTER_TIMEOUT_MS`).

## Exam

32 generated questions with computed answers (seed `s1`): arithmetic, dates, letters, state tracking, logic grids, program output, unit chains and word rules.

| Who | Passed | 95% interval | Level 1 | Level 2 | Level 3 | Middle time |
| --- | --- | --- | --- | --- | --- | --- |
| Claude, Fast tier | 31/32 | 84% to 99% | 8/8 | 8/8 | 15/16 | 6 s |
| Stand-in, small model | 23/31 | 57% to 86% | 8/8 | 7/8 | 8/15 | 15 s |
| Stand-in, large model | 32/32 | 89% to 100% | 8/8 | 8/8 | 16/16 | 7 s |

One answer of the small model is not counted: its stand-in sent no sign of life while it was thinking, and the app stopped waiting.

The first eight questions, alone and as a team:

| Who | Passed | Model messages per question | Middle time |
| --- | --- | --- | --- |
| Claude, Fast tier | 7/8 | 1 | 6 s |
| Stand-in, small model | 6/8 | 1 | 16 s |
| Stand-in, large model | 8/8 | 1 | 8 s |
| Council | 8/8 | 7 | 35 s |
| Collaborate | 8/8 | about 7 | 60 s |

The teams corrected the questions that single members got wrong. They did not beat the strongest member, which was right every time with one call. On questions with one correct answer, picking a strong model is better value than a team.

## Drawings

"An SVG of a pelican riding a bicycle" and two similar prompts. All 15 drawings are valid files. How good they look is for you to judge.

Each model alone:

![Three drawings by each of the three models: a pelican on a bicycle, an octopus at a piano, a hedgehog with a kite](images/benchmark-single.png)

One model compared with teams:

![The same three drawings by Claude alone, by Council and by Collaborate](images/benchmark-team.png)

## Run it yourself

```bash
npm run bench -- --suite pelican --modes single     # 9 calls with three providers
npm run bench -- --suite exam --modes single        # 96 calls
npm run bench -- --suite teamwork                   # about 230 calls
```

The [benchmark guide](benchmark.md) explains the options, the report, and how to compare two versions.
