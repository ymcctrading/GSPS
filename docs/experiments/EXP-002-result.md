# EXP-002 result: the long-only core against shuffled price paths

Verdict: **not judged**. By the owner's rule of 2026-12-08 the numbers go to the owner to read; for reference only, p = 0.1592 sits above the manifest's 5% line. 31 of 31 symbols fetched. 200 permuted paths, seed 20261207, $0.02/share, 0.5 minutes.

| Measure | Real | Permuted p5 / p50 / p95 | Paths at or above real | p |
|---|---:|---:|---:|---:|
| Long mean R (primary), 407 campaigns | 0.415 | 0.118 / 0.305 / 0.518 | 31 | 0.1592 |
| Short mean R, 234 campaigns | -0.307 | -0.449 / -0.353 / -0.199 | 62 | 0.3134 |
| All-sides mean R | 0.151 | -0.049 / 0.074 / 0.228 | 36 | 0.1841 |

Campaigns per permuted path (mean, both sides): 675.9.
Thresholds are those frozen in EXP-002. Development data, not a holdout; not point-in-time; today's large caps.

## Notes added with the result (manifest untouched)

- The manifest says 30 symbols; its list holds 31, and all 31 were fetched. Disclosed, not tuned.
- Run 2026-12-07 about 10:08 AM ET in the session environment (not Actions), from commit ef0234e plus the runner script. One configuration, read once.
- Reading: the real long mean R (+0.415) beats the middle of the shuffled paths (+0.305), but 31 of 200 shuffled paths did as well. Shuffling keeps each stock's drift, and these stocks rose over the window, so a long-only rule earns positive R on shuffled paths too. By the frozen rule this is **FAIL**: this test cannot separate the core's long edge from the sample's upward drift. It does not show the core has no edge; EXP-001's holdout and the random-entry controls are the tests that bear on that.
- Not measured: a drift-removed version (detrended paths) and the walk-forward form; either would be a new pre-registered experiment (EXP-003), not an edit to this one.
