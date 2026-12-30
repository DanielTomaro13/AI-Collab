# Benchmark results, December 2026

Two measurements are kept apart.

- **[Live run, 30 December 2026](benchmark-live-results.md).** The real Claude, Antigravity, and Grok programs, signed in. ChatGPT was not in that run. The sample is small (3 tasks per entry), and Work It Out missed 5 of its 9 tasks because the final reply was a review rather than the deliverable.
- **Stand-in run, 29 December 2026.** This page. Only the Claude seat ran its own subscription. The other three seats used stand-in Claude models.

These stand-in results are from [`npm run bench`](benchmark.md) with four agents, measured on December 29, 2026.

## Read this first

**Only the Claude seat ran its own subscription.** Grok, Antigravity, and ChatGPT were not signed in on the test machine, so other Claude models sat in those three seats and answered in the output format of those CLIs:

| Seat | Who answered |
| --- | --- |
| Claude | Claude, Fast tier (a mid-size model), through the app's normal adapter |
| Antigravity | Stand-in: a large Claude model |
| ChatGPT | Stand-in: a mid-size Claude model |
| Grok | Stand-in: a small Claude model |

So the numbers show how well the **app** passes work between four agents. They say nothing about how good Grok, Gemini, or GPT models are. For that, [run the benchmark](#run-it-yourself) on a computer where all four CLIs are signed in.

Some more limits:

- The groups are small (2 to 32 answers each). A difference such as 23 of 32 to 32 of 32 is clear; one such as 7 of 8 to 8 of 8 is not.
- Everything ran once, on the Fast tier, on Linux, with three tasks at the same time. Only the Auto checks were repeated, as described below.
- Three of the four models answered every exam question correctly. The exam is too easy to tell them apart.

## Does teamwork work?

| Check | Passed |
| --- | --- |
| Remembers a detail from the middle of a long earlier reply, in every way of working | 22/22 |
| Second part uses what the first part produced, in every way of working | 22/22 |
| Keeps a correction sent while the team is working (Work It Out, Work Together) | 4/4 |
| One more round keeps what was settled before (Work It Out) | 2/2 |
| Auto keeps an everyday prompt with one model | 10/10 |
| Auto starts a team when asked for one | 7/8, after a fix 8/8 |
| **All of the above** | **67/68** |

The one miss was "Get a second opinion from the other models on this plan". Auto asked a model where the prompt belongs, that model was busy with the other tasks, the time limit of 8 seconds (`ROUTER_TIMEOUT_MS`) ran out, and one agent answered. Auto now knows this wording without asking. All Auto checks were run again after that, with the same settings, and passed.

## Exam

32 generated questions with computed answers: arithmetic, dates, letters, state tracking, logic grids, program output, unit chains, and word rules.

| Who | Passed | 95% interval | Level 1 | Level 2 | Level 3 | Middle time |
| --- | --- | --- | --- | --- | --- | --- |
| Claude, Fast tier | 32/32 | 89% to 100% | 8/8 | 8/8 | 16/16 | 6 s |
| Stand-in for Antigravity, large model | 32/32 | 89% to 100% | 8/8 | 8/8 | 16/16 | 7 s |
| Stand-in for ChatGPT, mid-size model | 32/32 | 89% to 100% | 8/8 | 8/8 | 16/16 | 7 s |
| Stand-in for Grok, small model | 23/32 | 55% to 84% | 8/8 | 8/8 | 7/16 | 15 s |

The first eight questions, alone and as a team:

| Who | Passed | Model messages per question | Middle time |
| --- | --- | --- | --- |
| Claude, or the large or mid-size stand-in | 8/8 each | 1 | 6 to 7 s |
| Stand-in for Grok, small model | 5/8 | 1 | 15 s |
| Work It Out (Council) | 8/8 | 9 | 37 s |
| Work Together (Collaborate) | 8/8 | about 6 | 50 s |

A weak member did not pull the teams down. They also did not beat the strong members, which were right every time with one call. On questions with one correct answer, picking a strong model is better value than a team.

## Drawings

"An SVG of a pelican riding a bicycle" and two similar prompts. All 18 drawings are valid files. How good they look is for you to judge.

Each model alone:

![Three drawings by each of the four models: a pelican on a bicycle, an octopus at a piano, a hedgehog with a kite](images/benchmark-single.png)

One model compared with teams of four. A team needs 6 to 9 model messages and 70 to 95 seconds for a drawing, Claude alone one message and 10 seconds:

![The same three drawings by Claude alone, by Work It Out and by Work Together](images/benchmark-team.png)

## Before and after the changes of December 2026

An earlier measurement compared the version before the orchestration changes (commit `aedbe70`) with the first version that had them. It used three agents, with the same kind of stand-ins:

| Check | Before | After |
| --- | --- | --- |
| Remembers a detail from the middle of a long earlier reply | 0/32 | 32/32 |
| Keeps a correction sent while the team is working | 2/8 | 8/8 |
| Second part uses what the first part produced | 28/32 | 32/32 |
| One more round keeps what was settled before | 3/4 | 4/4 |
| **All of the above** | **33/76** | **76/76** |
| Auto sends a prompt to one model or to a team, as it should | 6/18 | 18/18 |

## Run it yourself

```bash
npm run bench -- --suite pelican --modes single     # 12 calls with four agents
npm run bench -- --suite exam --modes single        # 128 calls
npm run bench -- --suite teamwork                   # about 280 calls
```

The [benchmark guide](benchmark.md) explains the options, the report, and how to compare two versions.
