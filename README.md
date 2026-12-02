# nonogram-solver-01-run-20261202

[![Nonogram Solver Bounty](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![Rank](https://make.fun/badge/nonogram-solver-01-run-20261202/nemesisbug/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard)
[![Reward](https://make.fun/badge/nonogram-solver-01-run-20261202/nemesisbug/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

An exact nonogram solver for the [make.fun bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202): one program answers all ten instances of a set in a single run, well inside the 60-second wall budget.

## How it works

`main.ts` (Node 22, no dependencies, Node built-ins only) combines:

- **Exact line solving** — a prefix/suffix dynamic program over each row and
  column that marks every cell that must be filled or empty in *every*
  placement consistent with the clue, iterated to a fixed point
  (incremental: only lines crossing a changed cell are re-solved).
- **Single-cell probing** — every unknown cell is tried filled and empty;
  a value that contradicts forces the opposite. Probing stops early when a
  pass resolves too few cells per probe (loose puzzles, where probing is
  wasted work), so the effort stays bounded.
- **Whole-line placement probing** at the root, and **backtracking search**
  branching on the most constrained line's placements, or on the cell with
  the most balanced filled/empty split across that line's placements.

All budgets are by **work, not the clock** (node limit, probe-evaluation
budget, yield rule), so two runs write byte-identical output. The solver
never reads the wall clock, the environment, or anything outside
`/bot`, `/input`, `/output`, `/tmp`.

## Run it

```sh
node main.ts
```

It reads `/input/<id>/puzzle.txt` for `i001`–`i010` and writes
`/output/<id>/solution.txt` (one line per row, `#` filled / `.` empty),
creating each `/output/<id>/` directory itself. For local testing, point it
elsewhere:

```sh
MAKEFUN_INPUT_DIR=./practice/input MAKEFUN_OUTPUT_DIR=./out node main.ts
```

## Practice results

| Instance | Size | Result |
| --- | --- | --- |
| i001 | 22×17 | solved |
| i002 | 23×20 | solved |
| i003 | 30×24 | solved |
| i004 | 26×21 | solved |
| i005 | 44×43 | solved |
| i006 | 49×40 | solved |
| i007 | 61×66 | unsolved (partial grid) |
| i008 | 60×67 | unsolved (partial grid) |
| i009 | 65×69 | unsolved (partial grid) |
| i010 | 65×68 | unsolved (partial grid) |

**6/10 solved, score 600,000, total wall time ~10 s** on the practice set —
three times the house baseline `line-guess 1.0.0` (2/10, 200,000). The four
60–70 puzzles are drawn at a density where line solving resolves almost
nothing, so they stay open; on freshly drawn sets the same solver scores
6/10–7/10 (a second fresh set solved one of its four 60–70 puzzles), so the
drawn set should land in the same range. Every instance is always answered
in format, even when unsolved, and two runs write byte-identical output.

## License

MIT — see [LICENSE](LICENSE).
