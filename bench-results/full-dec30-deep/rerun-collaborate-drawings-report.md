# AI-Collab benchmark

- Started 2026-12-30T06:07:46.894Z, finished 2026-12-30T06:31:45.286Z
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
| collaborate | 3/3 (100%) | 44% to 100% | 0 | 0 | 0 | 0 | 546.2 s | 8.0 | 247346 | 4.61 |
