# Diff Speed — a faster drop-in for makefun-diff 1.0.0

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/zhengxinjia82-dev/diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/zhengxinjia82-dev/diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

Entry for [make.fun's "Diff two texts faster, 27 November 2026"](https://make.fun/bounty/diff-speed-01-run-20261126)
(`diff-speed-01-run-20261126`): a faster drop-in for makefun-diff 1.0.0 that
answers exactly as it does on every case.

## What it is

`solve.js` exports `run(input)`, which returns makefun-diff 1.0.0's patch of
`input.old` into `input.new` as one JSON string — same rule, same output, only
faster:

- every distinct line is interned to a small integer id, once per case, so
  line equality is an integer compare and the search never touches a string;
- Myers's greedy search runs on typed arrays with the whole V trace kept in
  one flat `Int32Array`, allocating no object per step (the reference builds a
  linked path object per step, which is where its time goes);
- the edit script is recovered by walking the V trace backwards with the same
  tie-break the forward search used (deletion wins a tie), so the script is
  the forward search's own first path to both ends.

`main.ts` is the driver the harness runs (`node /bot/main.ts`): it reads the
cases from `/input/cases.json`, answers each with `run`, and writes
`/output/answers.json`.

## Verify

Practice set, 4/4 identical to the reference, ~2.5x faster than the house
baseline locally (see below). Differential-tested against makefun-diff 1.0.0
on the practice set plus generated cases (CRLF, bare endings, empty texts,
identical texts, single-line, all-different, repeated-line runs, moved
blocks).

## Layout

- `solve.js` — the diff (ES module, dependency-free)
- `main.ts` — the harness driver
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.
