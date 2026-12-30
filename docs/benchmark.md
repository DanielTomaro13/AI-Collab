# Benchmark

`npm run bench` asks your AI subscriptions a fixed set of tasks through a temporary copy of the app and writes a report. Use it to compare providers and modes, or to compare the app before and after a change.

It starts its own server on a free loopback port with a temporary data folder and deletes that folder afterwards, also when you stop it with Ctrl+C or close the terminal. It never opens your `data/` database or the running app. It does use your real CLI logins, so it uses up part of your subscription limits.

See the [live results from 30 December 2026](benchmark-live-results.md) for a run with real Claude, Antigravity, and Grok accounts, and the [earlier stand-in results](benchmark-results.md) from 29 December 2026.

## Quick start

```bash
# How many model calls would this make? Nothing is run.
npm run bench -- --dry-run

# Three drawings from each provider
npm run bench -- --suite pelican --modes single

# The exam for each provider alone (32 calls per provider)
npm run bench -- --suite exam --modes single

# Does teamwork work? Routing, corrections, memory, hand-offs
npm run bench -- --suite teamwork
```

Before a run that uses at least one real provider, the command prints the usual and the highest possible number of model calls and asks before it starts. Tasks that need a second provider are left out of the estimate, and skipped, when only one is ready. All suites in all modes are about 1,100 calls with three providers and 1,350 with four, so start with one suite or add `--limit`. "At most" counts the calls the app itself can start; a CLI may repeat a request internally.

Results go to `bench-results/<date and time>/`:

| File | Content |
| --- | --- |
| `report.md` | A table per suite with pass counts, sample size and intervals |
| `results.json` | Every task with prompt, final text, outcome, latency, model messages, tokens and estimated cost |
| `drawings.html` | All drawings side by side, in one file |
| `drawings/` | Each drawing as an SVG. A file with scripts, outside references or elements that are not SVG is saved as `.svg.txt` and never shown |

The files are updated every few seconds during the run. The folder is ignored by Git. It holds the models' full answers.

## Suites

**`pelican`** asks for "an SVG of a pelican riding a bicycle", a well-known informal test, and two similar drawings. The automatic checks say only whether the file is valid: well-formed, with a size, at least eight shapes, only SVG elements, no scripts and nothing loaded from elsewhere. They do not judge the drawing. Open `drawings.html` and compare for yourself.

**`exam`** has 32 questions generated from `--seed`: arithmetic, dates, letters and positions, state tracking, logic grids, program output, unit chains and word rules. Code computes each correct answer. Logic grids are checked to have exactly one solution, and program output comes from running the program. The questions have three levels, and half of them are level 3. An answer counts only when the last `ANSWER:` line matches exactly.

**`teamwork`** tests the app more than the models:

| Check | Modes |
| --- | --- |
| Remembers a detail from the middle of a long earlier reply | all |
| Keeps a correction sent while the team is working | Council, Collaborate |
| Second part uses what the first part produced | all |
| Starts with the finished work itself, not with a review of the drafts | all |
| +1 Round keeps what was settled before | Council |
| Keeps an everyday prompt with one model | Auto |
| Starts a team when asked for one | Auto |

A routing check stops the run as soon as the route is known. Routing prompts are fixed, so `--runs` does not repeat them.

## The library suite

```bash
# What would it cost? Nothing is run.
npm run bench -- --suite library --dry-run

# One item, or a small run of all
npm run bench -- --suite library --item three-drafts
npm run bench -- --suite library --small
```

This suite plays the [roles, skills, workflows and scheduled tasks](library.md) that come with the app. It runs on its own, not together with the others.

1. **Play.** The cases in `bench/library/` hold messages of invented people: ordinary ones, one where something is missing, and one with a trap. Each is answered with the library and with the line that a person would type instead. A workflow also has to beat one agent that gets all its steps in one text. Dates follow the day of the run, and a task that goes on from the day before is played with the clock of the temporary server set forward.
2. **Check.** Code looks for what has to be there and what must not be, such as a number, a last day, or a quotation that nobody wrote.
3. **Compare.** Another model reads both answers without knowing what made them, once in each order. When the order changes the verdict, it is a tie.

`report.md` names the wins, ties and losses of each item. `pairs/` holds what each case began with, all answers and all verdicts, for you to read: that says more than the numbers, because three or four cases for each item are few. What an agent found on the web has to be checked by you as well.

| Option | Meaning |
| --- | --- |
| `--item <list>` | Only these, for example `editor,morning-briefing` |
| `--small` | At most three cases of each item, compared in one order only |
| `--agent <provider>` | Who answers when one agent works alone (default: the first that is ready and may search the web and read folders) |
| `--judge <provider>` | Who compares (default: another one that is ready, or the same one when there is no other) |

Everybody who is ready takes part in the workflows. `--modes`, `--runs`, `--seed`, `--limit` and `--compare` are not for this suite. The [results so far](library-results.md) are from before it existed.

## Options

| Option | Meaning |
| --- | --- |
| `--suite <list>` | `pelican`, `exam`, `teamwork` (default: all three), or [`library`](#the-library-suite) |
| `--modes <list>` | `single` (every provider alone), `single:<provider>`, `auto`, `parallel`, `council`, `collaborate` (default: all) |
| `--providers <list>` | `claude`, `grok`, `antigravity`, `codex` (default: all) |
| `--runs <n>` | Repeat with new questions from the same seed |
| `--seed <text>` | The same seed gives the same questions |
| `--limit <n>` | Only the first n tasks of each suite for each mode |
| `--quality fast\|deep` | Model tier (default: `fast`) |
| `--concurrency <n>` | Tasks at the same time, 1 to 4 (default: 2). Use 1 when you compare speed |
| `--timeout <seconds>` | Longest wait for one message to be answered (default: 900) |
| `--out <folder>` | Where to write the results |
| `--server-dir <path>` | Benchmark another checkout of this repository |
| `--port <n>` | Port of the temporary server |
| `--keep` | Keep the temporary data folder |
| `--dry-run` | Print the call estimate and stop |
| `--yes` | Start without asking. Needed when no terminal is attached |
| `--json` | Print the results as JSON on standard output |
| `--compare <before> <after>` | Compare two `results.json` files |

## Reading the report

- **Passed** is, for example, `23/30`. The 95% Wilson interval beside it shows how far chance alone could move that score. The report names a difference only when two intervals do not overlap.
- **Wrong** means a usable answer that does not match. **No usable answer** means a reply without the requested form. Both count as not passed.
- **Errors** (a reached quota, a timeout, a missing login) and **skipped** tasks are listed with their reason and never count as wrong. After a quota or login error, the remaining tasks for that provider, and for teams that include it, are skipped.
- **Pauses**: after three failures in a row the app pauses a provider for a minute. The benchmark waits for it and then sends one task first. If the provider fails again after two pauses, its remaining tasks are skipped.
- **Incomplete teams**: when a team member drops out of a Council, Collaborate or Auto run, the answer is not the team's, so it is listed as the error `TEAM_INCOMPLETE` and not judged. In Parallel mode the other agents' own replies still count, unless the task has a follow-up message.
- **How teams worked** lists judged answers where the app carried on after a failed step, or where the plan gave work to only part of the team.
- **Estimated cost** is the price the CLI reports for the same tokens on a paid API. A subscription is not charged this amount.
- In Parallel mode each agent gets its own row. When Auto shows several replies side by side, all of them must pass.
- With the mock provider (`AI_COLLAB_DEFAULT_TRANSPORT=mock`) everything runs without a model. Those scores are meaningless, and the report says so.

## Comparing before and after a change

Run the same seed and options against both checkouts, then compare the two files:

```bash
git worktree add ../ai-collab-before <commit>
(cd ../ai-collab-before && npm ci)

npm run bench -- --seed check1 --suite teamwork --server-dir ../ai-collab-before --out bench-results/before
npm run bench -- --seed check1 --suite teamwork --out bench-results/after
npm run bench -- --compare bench-results/before/results.json bench-results/after/results.json
```

The tasks and grading always come from the checkout you run the command in, so both sides get the same questions. Two answers per check are too few to prove a small change: use `--runs 3` or more.

## Settings it uses

The temporary server takes over your provider settings from `.env` and the environment, including the paths of the programs (`CLAUDE_BIN` and so on). It always listens on `127.0.0.1` only and never switches from a subscription to a paid API. A provider that you set to `api` is used and billed as usual, within your `MAX_RUN_COST_USD` and `MAX_DAILY_COST_USD`; reaching the daily limit ends the benchmark. Without such a provider both limits are off, because subscription CLIs report only an estimated price.

Grok and ChatGPT keep their logins inside the app's data folder, so the benchmark points `AI_COLLAB_GROK_HOME_DIR` at your existing `data/grok-home` and `AI_COLLAB_CODEX_HOME_DIR` at `data/codex-home`. The benchmark does not write login files. As in normal use, the server renews its own `config.toml` policy there, and the CLIs may refresh their logins. When you run an older checkout with `--server-dir`, do it while the app is idle.

Hard questions can take longer than the app's own limit for one reply. If the report lists `CLI_TIMEOUT_WALL` errors, raise it for the run (the default is 15 minutes): `WALL_TIMEOUT_MS=1800000 npm run bench -- --suite exam --quality deep`.
