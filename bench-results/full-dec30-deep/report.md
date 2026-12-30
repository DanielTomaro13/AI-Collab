# AI-Collab benchmark

- Started 2026-12-30T01:25:50.005Z, finished 2026-12-30T05:06:59.226Z
- Server: commit 4dfed29
- Seed `full-dec30`, 1 run, quality deep, 2 at a time, limit none
- antigravity: used through cli-oneshot
- claude: used through cli-oneshot
- grok: used through cli-oneshot

Passed counts the answers that could be judged. The interval is a 95% Wilson interval for that sample size: a small sample gives a wide one. Errors such as a reached quota, a timeout or a missing login are listed but never count as wrong answers.
Estimated cost is the price the CLI reports for the same tokens on a paid API. A subscription is not charged this amount.
Tokens are input plus output as each CLI reports them. Some CLIs leave cached input out, so compare tokens only within one provider.

## Drawings (pelican)

**Automatic checks say only whether the file is a valid, self-contained SVG. They do not judge the drawing: compare the pictures yourself.** Open `drawings.html` to see them side by side.

| Entry | Valid file | 95% interval | Not valid | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| single:antigravity | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 33.8 s | 1.0 | 26565 | not reported |
| single:claude | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 65.4 s | 1.0 | 5022 | 0.64 |
| single:grok | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 38.7 s | 1.0 | 14972 | not reported |
| auto | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 60.3 s | 1.0 | 5148 | 0.61 |
| parallel/antigravity | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 48.6 s | 1.0 | 23628 | not reported |
| parallel/claude | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 55.2 s | 1.0 | 5045 | 0.70 |
| parallel/grok | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 31.9 s | 1.0 | 10319 | not reported |
| council | 0/3 (0%) | 0% to 56% | 0 | 3 | 0 | 0 | 224.9 s | 7.0 | 157855 | 2.40 |
| collaborate | 2/2 (100%) | 34% to 100% | 0 | 0 | 1 | 0 | 468.1 s | 8.0 | 174242 | 3.97 |

Not passed:

| Task | Entry | What was tested | Expected | Given | Why |
| --- | --- | --- | --- | --- | --- |
| drawing-1-pelican-bicycle | council | pelican-bicycle | - | - | No complete \<svg\> in the reply |
| drawing-1-hedgehog-kite | council | hedgehog-kite | - | - | No complete \<svg\> in the reply |
| drawing-1-octopus-piano | council | octopus-piano | - | - | No complete \<svg\> in the reply |

Not counted:

- 1 x collaborate: error BENCH_TIMEOUT, No result within 900 seconds.

## Exam

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| single:antigravity | 30/30 (100%) | 89% to 100% | 0 | 0 | 2 | 0 | 16.7 s | 1.0 | 21604 | not reported |
| single:claude | 29/32 (91%) | 76% to 97% | 3 | 0 | 0 | 0 | 12.8 s | 1.0 | 1756 | 2.78 |
| single:grok | 29/31 (94%) | 79% to 98% | 2 | 0 | 1 | 0 | 34.5 s | 1.0 | 13436 | not reported |
| auto | 32/32 (100%) | 89% to 100% | 0 | 0 | 0 | 0 | 17.7 s | 1.0 | 1769 | 2.35 |
| parallel/antigravity | 29/30 (97%) | 83% to 99% | 1 | 0 | 2 | 0 | 16.9 s | 1.0 | 21397 | not reported |
| parallel/claude | 31/32 (97%) | 84% to 99% | 1 | 0 | 0 | 0 | 14.1 s | 1.0 | 1760 | 2.59 |
| parallel/grok | 29/31 (94%) | 79% to 98% | 2 | 0 | 1 | 0 | 30.8 s | 1.0 | 11850 | not reported |
| council | 30/30 (100%) | 89% to 100% | 0 | 0 | 2 | 0 | 81.8 s | 7.0 | 75783 | 7.70 |
| collaborate | 30/31 (97%) | 84% to 99% | 0 | 1 | 1 | 0 | 132.2 s | 6.9 | 95542 | 15.11 |

| Entry | Level 1 | Level 2 | Level 3 |
| --- | --- | --- | --- |
| single:antigravity | 8/8 | 8/8 | 14/14 |
| single:claude | 8/8 | 8/8 | 13/16 |
| single:grok | 8/8 | 8/8 | 13/15 |
| auto | 8/8 | 8/8 | 16/16 |
| parallel/antigravity | 8/8 | 8/8 | 13/14 |
| parallel/claude | 8/8 | 8/8 | 15/16 |
| parallel/grok | 8/8 | 8/8 | 13/15 |
| council | 8/8 | 8/8 | 14/14 |
| collaborate | 8/8 | 8/8 | 14/15 |

| Entry | arithmetic | code | constraints | dates | letters | logic | tracking | units |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| single:antigravity | 4/4 | 2/2 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| single:claude | 4/4 | 4/4 | 3/4 | 4/4 | 3/4 | 4/4 | 4/4 | 3/4 |
| single:grok | 4/4 | 2/3 | 3/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| auto | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| parallel/antigravity | 4/4 | 2/2 | 4/4 | 4/4 | 3/4 | 4/4 | 4/4 | 4/4 |
| parallel/claude | 4/4 | 4/4 | 3/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| parallel/grok | 3/4 | 3/3 | 3/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| council | 4/4 | 2/2 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| collaborate | 4/4 | 3/3 | 4/4 | 4/4 | 3/4 | 4/4 | 4/4 | 4/4 |

- No clear difference: all the 95% intervals overlap.

How teams worked:

- 3 x collaborate: judged although the plan gave work to only part of the team

Not passed:

| Task | Entry | What was tested | Expected | Given | Why |
| --- | --- | --- | --- | --- | --- |
| exam-1-03-letters-l3 | single:claude | letters, level 3 | YWWKCDPNNVYWNPMZBFLRWYCJRSGSQZKBRHGKVQTMJLWSXYMYVYFPGBDHFXYJLGTMRHWNRCTQZKSCSWVDBPMXV | YWWKCDPNNVYWNPMZBFLRWYCJRSGSQZKBRHGKVQTMJLWSXYMYVYFPGBDHFXYJLGTMRHWNRCTQZKSCSWVDBPMX | Wrong answer |
| exam-1-03-letters-l3 | parallel/antigravity | letters, level 3 | YWWKCDPNNVYWNPMZBFLRWYCJRSGSQZKBRHGKVQTMJLWSXYMYVYFPGBDHFXYJLGTMRHWNRCTQZKSCSWVDBPMXV | YWWKCDPXNVYWNPMZBFLRWYCJRSGSQZKBRHGKVQTMJLWSXYMYVYFPGBDHFXYJLGTMRHWNRCTQZKSCSWVDBPMXV | Wrong answer |
| exam-1-14-code-l3 | single:grok | code, level 3 | 487666846:3560 | 894143930:3560 | Wrong answer |
| exam-1-16-constraints-l3 | single:grok | constraints, level 3 | ddttzttdmpprbrllll | ddttttdmpprbrllll | Wrong answer |
| exam-1-16-constraints-l3 | parallel/grok | constraints, level 3 | ddttzttdmpprbrllll | ddttttmdpprbrllll | Wrong answer |
| exam-1-17-arithmetic-l3 | parallel/grok | arithmetic, level 3 | 582120 | 328398 | Wrong answer |
| exam-1-19-letters-l3 | collaborate | letters, level 3 | MPJXDNFSYDHXZKSCZPDCDKSSRQFPBWPKVKDVGNMKMSDSRWVBHVYJMZGMZXNTNYXXHLCRVQFVS | - | No "ANSWER:" line in the reply |
| exam-1-23-units-l3 | single:claude | units, level 3 | 155863390481594152657421875/618922269153371372969472 | 155863390481594152657421875/618922269192513972969472 | Wrong answer |
| exam-1-32-constraints-l3 | single:claude | constraints, level 3 | ddpzcgmbdpptvvvbrndllll | ddpzocgmbdpptvvvbrndllll | Wrong answer |
| exam-1-32-constraints-l3 | parallel/claude | constraints, level 3 | ddpzcgmbdpptvvvbrndllll | ddpzocgmbdpptvvvbrndllll | Wrong answer |

Not counted:

- 2 x single:antigravity: error CLI_TIMEOUT_STALL, Antigravity was stopped because it sent nothing for 2 minutes.
- 2 x parallel/antigravity: error CLI_TIMEOUT_STALL, Antigravity was stopped because it sent nothing for 2 minutes.
- 2 x council: error TEAM_INCOMPLETE, Not answered by the whole team. antigravity: Antigravity was stopped because it sent nothing for 2 minutes.
- 1 x single:grok: error CLI_EXIT_NONZERO, Agent Looping Detected: The model got stuck in a repeating response pattern, so this turn was stopped. Please try again with a different model or start a new c…
- 1 x parallel/grok: error CLI_EXIT_NONZERO, Agent Looping Detected: The model got stuck in a repeating response pattern, so this turn was stopped. Please try again with a different model or start a new c…
- 1 x collaborate: error TEAM_INCOMPLETE, Not answered by the whole team. antigravity: Antigravity was stopped because it sent nothing for 2 minutes.

## Teamwork

Each check measures something different, so they are never added up.

### Keeps a correction sent while the team is working

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| council | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 77.7 s | 7.0 | 53754 | 0.30 |
| collaborate | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 62.0 s | 5.5 | 28830 | 0.28 |

- No clear difference: all the 95% intervals overlap.

### Auto keeps an everyday prompt with one model

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| auto | 10/10 (100%) | 72% to 100% | 0 | 0 | 0 | 0 | 0.2 s | 1.0 | not reported | not reported |

### Auto starts a team when asked for one

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| auto | 8/8 (100%) | 68% to 100% | 0 | 0 | 0 | 0 | 3.3 s | 2.1 | 797 | 0.01 |

### Remembers a detail from the middle of a long reply

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| single:antigravity | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 31.4 s | 2.0 | 32151 | not reported |
| single:claude | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 56.0 s | 2.0 | 7066 | 0.24 |
| single:grok | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 47.0 s | 2.0 | 11325 | not reported |
| auto | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 49.4 s | 2.0 | 7021 | 0.19 |
| parallel/antigravity | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 28.7 s | 2.0 | 35078 | not reported |
| parallel/claude | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 55.6 s | 2.0 | 11855 | 0.30 |
| parallel/grok | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 44.3 s | 2.0 | 15179 | not reported |
| council | 1/2 (50%) | 9% to 91% | 0 | 1 | 0 | 0 | 164.5 s | 10.5 | 136596 | 1.00 |
| collaborate | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 228.3 s | 13.0 | 138409 | 1.34 |

- No clear difference: all the 95% intervals overlap.

### Second part uses what the first part produced

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| single:antigravity | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 13.5 s | 1.0 | 14809 | not reported |
| single:claude | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 10.5 s | 1.0 | 1197 | 0.05 |
| single:grok | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 20.0 s | 1.0 | 9003 | not reported |
| auto | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 12.0 s | 1.0 | 1190 | 0.04 |
| parallel/antigravity | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 12.5 s | 1.0 | 14657 | not reported |
| parallel/claude | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 10.5 s | 1.0 | 1201 | 0.04 |
| parallel/grok | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 19.3 s | 1.0 | 5643 | not reported |
| council | 0/2 (0%) | 0% to 66% | 2 | 0 | 0 | 0 | 86.7 s | 7.0 | 58895 | 0.45 |
| collaborate | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 93.9 s | 7.0 | 44977 | 0.42 |

- No clear difference: all the 95% intervals overlap.

### +1 Round keeps what was settled before

| Entry | Passed | 95% interval | Wrong | No usable answer | Errors (not counted) | Skipped (not counted) | Median time | Model messages per task | Tokens per task | Estimated cost (USD) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| council | 2/2 (100%) | 34% to 100% | 0 | 0 | 0 | 0 | 145.8 s | 11.0 | 105818 | 0.85 |

How teams worked:

- 1 x collaborate: judged although the plan gave work to only part of the team

Not passed:

| Task | Entry | What was tested | Expected | Given | Why |
| --- | --- | --- | --- | --- | --- |
| teamwork-1-handoff-1 | council | name and announce a repair workshop | the same name and code in both parts | Velmendra, VR1847 | The parts use different codes: VR1847, KT4827, FX4829 |
| teamwork-1-recall-2 | council | register of mountain huts | - | - | The first reply did not contain the register it was asked for |
| teamwork-1-handoff-2 | council | name and announce a night market | the same name and code in both parts | LUMIVORA, LX4827 | The parts use different codes: ML4829, NM4827, LX4827 |
