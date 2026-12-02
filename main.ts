// Nonogram solver — exact line solving + propagation + probing + backtracking.
//
// Approach: every row/column is solved exactly with a prefix/suffix dynamic
// program over its clue (cells forced in every consistent placement are fixed).
// Propagation is incremental: only lines crossing a changed cell are re-solved,
// so trying one cell costs a fraction of a full pass. When propagation stalls,
// the solver probes — single cells first (a value that contradicts forces the
// opposite), then whole-line placements — and only then backtracks, branching
// on the unknown cell whose placement split is most balanced. No clock, no
// randomness, no environment reads: the search is cut off only by a fixed work
// (node) budget, so two runs write byte-identical output.
//
// Input:  /input/<id>/puzzle.txt  — "<width> <height>", then one line of block
//         lengths per row (top to bottom), then one per column (left to right);
//         an empty clue is written "0".
// Output: /output/<id>/solution.txt — one line per row, '#' filled, '.' empty.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEBUG = !!process.env.MAKEFUN_DEBUG;

// Work budget: max search nodes (one node = one propagation to a fixed point)
// spent on a single puzzle. Fixed by work, never by the clock, so the output
// is deterministic. Unsolved puzzles still get a format-valid answer.
// Search node budget, by puzzle size. Puzzles that yield to this solver need
// only a handful of nodes (the practice mediums solve in <= 6); the loose
// 60-70 tier never does, so its budget is kept small to bound wasted work.
// (Work, not clock, so the bound is deterministic.)
const NODE_LIMIT_SMALL = 1000;
const NODE_LIMIT_LARGE = 200;
const LARGE_AREA = 2500;
// Max single-cell probe evaluations (one value tried on one cell) per puzzle.
// A backstop only; the yield rule below is what normally stops probing.
const PROBE_BUDGET = 60000;
// Stop probing when a full pass resolves fewer than one cell per this many
// probe evaluations: probing is not paying off on loose puzzles. (Measured:
// a productive pass resolves >= 1 cell per ~33 probes and improves as the
// grid tightens; a loose 60x70 pass resolves ~1 per 2000+.)
const PROBE_YIELD = 100;
// Line probing only tries lines with at most this many placements.
const PROBE_MAX_PLACEMENTS = 24;
// Branching on whole-line placements only up to this many placements.
const BRANCH_MAX_PLACEMENTS = 12;
// Single-cell probing runs at search depths up to this one (root = 0).
const CELL_PROBE_MAX_DEPTH = 0;

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---------------------------------------------------------------------------
// Puzzle parsing
// ---------------------------------------------------------------------------

function parseClue(text) {
  const s = (text ?? '').trim();
  if (s === '' || s === '0') return [];
  return s.split(/\s+/).map(Number);
}

function parsePuzzle(text) {
  const lines = text.split('\n');
  const [w, h] = lines[0].trim().split(/\s+/).map(Number);
  const rows = [];
  for (let r = 0; r < h; r++) rows.push(parseClue(lines[1 + r]));
  const cols = [];
  for (let c = 0; c < w; c++) cols.push(parseClue(lines[1 + h + c]));
  return { w, h, rows, cols };
}

// ---------------------------------------------------------------------------
// Exact line solver
//
// cells: Int8Array of length n (0 unknown, 1 filled, 2 empty), clue: number[].
// fwd[i][b]: the first b blocks fit inside cells [0..i).
// bwd[i][b]: blocks b..k-1 fit inside cells [i..n).
// A cell is forced filled when no consistent placement leaves it empty, and
// forced empty when no consistent placement fills it.
// Returns -1 on contradiction, 0 when nothing changed, 1 when cells changed.
//
// Scratch tables are module-level and reused, so no allocation happens here.
// ---------------------------------------------------------------------------

const MAX_N = 72;
const MAX_K = 72;
const FWD = new Uint8Array((MAX_N + 1) * (MAX_K + 1));
const BWD = new Uint8Array((MAX_N + 1) * (MAX_K + 1));
const CAN_FILL = new Uint8Array(MAX_N);
const CAN_EMPTY = new Uint8Array(MAX_N);
const BAD = new Uint8Array(MAX_N + 1);
const CNT = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const FWDC = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const BWDC = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const FILL_CNT = new Float64Array(MAX_N);

function solveLine(cells, clue) {
  const n = cells.length;
  const k = clue.length;
  const W = k + 1;

  // Prefix pass.
  FWD[0] = 1;
  for (let i = 1; i <= n; i++) {
    FWD[i * W] = FWD[(i - 1) * W] && cells[i - 1] !== FILLED ? 1 : 0;
  }
  for (let b = 1; b <= k; b++) {
    const len = clue[b - 1];
    for (let i = 0; i <= n; i++) {
      let ok = 0;
      if (i > 0 && FWD[(i - 1) * W + b] && cells[i - 1] !== FILLED) ok = 1;
      if (!ok && i >= len) {
        const s = i - len;
        let fit = 1;
        for (let j = s; j < i; j++) {
          if (cells[j] === EMPTY) { fit = 0; break; }
        }
        if (fit) {
          if (b === 1) {
            if (FWD[s * W]) ok = 1;
          } else if (s > 0 && cells[s - 1] !== FILLED && FWD[(s - 1) * W + b - 1]) {
            ok = 1;
          }
        }
      }
      FWD[i * W + b] = ok;
    }
  }
  if (!FWD[n * W + k]) return -1;

  // Suffix pass.
  BWD[n * W + k] = 1;
  for (let i = n - 1; i >= 0; i--) {
    BWD[i * W + k] = BWD[(i + 1) * W + k] && cells[i] !== FILLED ? 1 : 0;
  }
  for (let b = k - 1; b >= 0; b--) {
    const len = clue[b];
    for (let i = n; i >= 0; i--) {
      let ok = 0;
      if (i < n && BWD[(i + 1) * W + b] && cells[i] !== FILLED) ok = 1;
      if (!ok && i + len <= n) {
        let fit = 1;
        for (let j = i; j < i + len; j++) {
          if (cells[j] === EMPTY) { fit = 0; break; }
        }
        if (fit) {
          if (b === k - 1) {
            if (BWD[(i + len) * W + k]) ok = 1;
          } else if (i + len < n && cells[i + len] !== FILLED && BWD[(i + len + 1) * W + b + 1]) {
            ok = 1;
          }
        }
      }
      BWD[i * W + b] = ok;
    }
  }

  // Which cells can be empty: some split of the blocks around the cell.
  for (let i = 0; i < n; i++) {
    let e = 0;
    for (let b = 0; b <= k; b++) {
      if (FWD[i * W + b] && BWD[(i + 1) * W + b]) { e = 1; break; }
    }
    CAN_EMPTY[i] = e;
  }

  // Which cells can be filled: some block covers the cell in a placement.
  // Prefix sums of "cell cannot be filled" make the block-fit test O(1).
  BAD[0] = 0;
  for (let i = 0; i < n; i++) BAD[i + 1] = BAD[i] + (cells[i] === EMPTY ? 1 : 0);
  for (let i = 0; i < n; i++) CAN_FILL[i] = 0;
  for (let b = 0; b < k; b++) {
    const len = clue[b];
    for (let s = 0; s + len <= n; s++) {
      if (BAD[s + len] - BAD[s] !== 0) continue;
      const pre = b === 0
        ? FWD[s * W]
        : s > 0 && cells[s - 1] !== FILLED && FWD[(s - 1) * W + b];
      if (!pre) continue;
      const suf = b === k - 1
        ? BWD[(s + len) * W + k]
        : s + len < n && cells[s + len] !== FILLED && BWD[(s + len + 1) * W + b + 1];
      if (!suf) continue;
      for (let j = s; j < s + len; j++) CAN_FILL[j] = 1;
    }
  }

  let changed = 0;
  for (let i = 0; i < n; i++) {
    if (cells[i] !== UNKNOWN) continue;
    if (!CAN_FILL[i] && !CAN_EMPTY[i]) return -1;
    if (!CAN_EMPTY[i]) { cells[i] = FILLED; changed = 1; }
    else if (!CAN_FILL[i]) { cells[i] = EMPTY; changed = 1; }
  }
  return changed;
}

// Count the consistent placements of a line, capped at cap + 1 (cap reached
// means "many"). Counting follows the same prefix DP; each placement is one
// path through it, so the count is exact.
function countPlacements(cells, clue, cap) {
  const n = cells.length;
  const k = clue.length;
  const W = k + 1;
  CNT[0] = 1;
  for (let i = 1; i <= n; i++) {
    CNT[i * W] = cells[i - 1] !== FILLED ? CNT[(i - 1) * W] : 0;
    if (CNT[i * W] > cap) CNT[i * W] = cap + 1;
  }
  for (let b = 1; b <= k; b++) {
    const len = clue[b - 1];
    for (let i = 0; i <= n; i++) {
      let total = 0;
      if (i > 0 && cells[i - 1] !== FILLED) total += CNT[(i - 1) * W + b];
      if (i >= len) {
        const s = i - len;
        let fit = 1;
        for (let j = s; j < i; j++) {
          if (cells[j] === EMPTY) { fit = 0; break; }
        }
        if (fit) {
          if (b === 1) total += CNT[s * W];
          else if (s > 0 && cells[s - 1] !== FILLED) total += CNT[(s - 1) * W + b - 1];
        }
      }
      CNT[i * W + b] = total > cap ? cap + 1 : total;
    }
  }
  return CNT[n * W + k];
}

// For each cell of a line, count the consistent placements that fill it
// (capped). Returns the total placement count. Used to pick the branching
// cell with the most balanced filled/empty split.
function countFillPerCell(cells, clue, cap) {
  const n = cells.length;
  const k = clue.length;
  const W = k + 1;
  FWDC[0] = 1;
  for (let i = 1; i <= n; i++) {
    FWDC[i * W] = cells[i - 1] !== FILLED ? FWDC[(i - 1) * W] : 0;
    if (FWDC[i * W] > cap) FWDC[i * W] = cap + 1;
  }
  for (let b = 1; b <= k; b++) {
    const len = clue[b - 1];
    for (let i = 0; i <= n; i++) {
      let total = 0;
      if (i > 0 && cells[i - 1] !== FILLED) total += FWDC[(i - 1) * W + b];
      if (i >= len) {
        const s = i - len;
        let fit = 1;
        for (let j = s; j < i; j++) {
          if (cells[j] === EMPTY) { fit = 0; break; }
        }
        if (fit) {
          if (b === 1) total += FWDC[s * W];
          else if (s > 0 && cells[s - 1] !== FILLED) total += FWDC[(s - 1) * W + b - 1];
        }
      }
      FWDC[i * W + b] = total > cap ? cap + 1 : total;
    }
  }
  BWDC[n * W + k] = 1;
  for (let i = n - 1; i >= 0; i--) {
    BWDC[i * W + k] = cells[i] !== FILLED ? BWDC[(i + 1) * W + k] : 0;
    if (BWDC[i * W + k] > cap) BWDC[i * W + k] = cap + 1;
  }
  for (let b = k - 1; b >= 0; b--) {
    const len = clue[b];
    for (let i = n; i >= 0; i--) {
      let total = 0;
      if (i < n && cells[i] !== FILLED) total += BWDC[(i + 1) * W + b];
      if (i + len <= n) {
        let fit = 1;
        for (let j = i; j < i + len; j++) {
          if (cells[j] === EMPTY) { fit = 0; break; }
        }
        if (fit) {
          if (b === k - 1) total += BWDC[(i + len) * W + k];
          else if (i + len < n && cells[i + len] !== FILLED) total += BWDC[(i + len + 1) * W + b + 1];
        }
      }
      BWDC[i * W + b] = total > cap ? cap + 1 : total;
    }
  }
  const total = FWDC[n * W + k];
  for (let i = 0; i < n; i++) FILL_CNT[i] = 0;
  BAD[0] = 0;
  for (let i = 0; i < n; i++) BAD[i + 1] = BAD[i] + (cells[i] === EMPTY ? 1 : 0);
  for (let b = 0; b < k; b++) {
    const len = clue[b];
    for (let s = 0; s + len <= n; s++) {
      if (BAD[s + len] - BAD[s] !== 0) continue;
      const pre = b === 0
        ? FWDC[s * W]
        : s > 0 && cells[s - 1] !== FILLED && FWDC[(s - 1) * W + b];
      if (!pre) continue;
      const suf = b === k - 1
        ? BWDC[(s + len) * W + k]
        : s + len < n && cells[s + len] !== FILLED && BWDC[(s + len + 1) * W + b + 1];
      if (!suf) continue;
      const ways = Math.min(cap, pre) * Math.min(cap, suf);
      for (let j = s; j < s + len; j++) {
        FILL_CNT[j] = Math.min(cap, FILL_CNT[j] + ways);
      }
    }
  }
  return total;
}

// Enumerate every consistent placement of a line as a list of [start, length]
// pairs. Assumes the line is consistent and the count is small.
function enumeratePlacements(cells, clue, out, pos, b, acc) {
  const n = cells.length;
  const k = clue.length;
  if (b === k) {
    for (let i = pos; i < n; i++) if (cells[i] === FILLED) return;
    out.push(acc.slice());
    return;
  }
  // Cell pos stays empty (a gap).
  if (pos < n && cells[pos] !== FILLED) {
    enumeratePlacements(cells, clue, out, pos + 1, b, acc);
  }
  // Block b starts at pos. The cell right after the block must be empty
  // (the mandatory gap, or a trailing empty cell after the last block).
  const len = clue[b];
  if (pos + len <= n) {
    let fit = 1;
    for (let j = pos; j < pos + len; j++) {
      if (cells[j] === EMPTY) { fit = 0; break; }
    }
    if (fit && (pos + len >= n || cells[pos + len] !== FILLED)) {
      acc.push([pos, len]);
      enumeratePlacements(cells, clue, out, pos + len + 1, b + 1, acc);
      acc.pop();
    }
  }
}

// ---------------------------------------------------------------------------
// Whole-grid solver
// ---------------------------------------------------------------------------

class Solver {
  constructor(puzzle) {
    this.w = puzzle.w;
    this.h = puzzle.h;
    this.rows = puzzle.rows;
    this.cols = puzzle.cols;
    this.nodes = 0;
    this.aborted = false;
    this.probesUsed = 0;
    this.nodeLimit = puzzle.w * puzzle.h > LARGE_AREA ? NODE_LIMIT_LARGE : NODE_LIMIT_SMALL;
    this.buf = new Int8Array(Math.max(puzzle.w, puzzle.h));
    this.changedBuf = new Int32Array(Math.max(puzzle.w, puzzle.h));
  }

  // Extract a line's cells into buf (length n). isRow: row r / column c.
  readLine(grid, isRow, idx, buf) {
    if (isRow) {
      const base = idx * this.w;
      for (let i = 0; i < this.w; i++) buf[i] = grid[base + i];
    } else {
      for (let i = 0; i < this.h; i++) buf[i] = grid[i * this.w + idx];
    }
  }

  // Write buf back into the grid, collecting the positions that changed
  // into changed (array of cell indices along the line). Returns the count.
  writeLine(grid, isRow, idx, buf, changed) {
    let count = 0;
    if (isRow) {
      const base = idx * this.w;
      for (let i = 0; i < this.w; i++) {
        if (grid[base + i] !== buf[i]) { grid[base + i] = buf[i]; changed[count++] = i; }
      }
    } else {
      for (let i = 0; i < this.h; i++) {
        if (grid[i * this.w + idx] !== buf[i]) { grid[i * this.w + idx] = buf[i]; changed[count++] = i; }
      }
    }
    return count;
  }

  // Line indices crossing the changed cells of a line: for a row, the columns
  // of its changed cells; for a column, the rows. Appends to seeds.
  crossSeeds(isRow, idx, changed, nChanged, seeds) {
    if (isRow) {
      for (let t = 0; t < nChanged; t++) seeds.push(this.h + changed[t]);
    } else {
      for (let t = 0; t < nChanged; t++) seeds.push(changed[t]);
    }
  }

  isSolved(grid) {
    for (let i = 0; i < this.w * this.h; i++) {
      if (grid[i] === UNKNOWN) return false;
    }
    return true;
  }

  // Propagate lines to a fixed point. seeds (optional) are the line indices
  // to start from — null means all lines. Only lines crossing a changed cell
  // are re-solved, so a propagate after one changed cell is cheap.
  // Returns 'solved' | 'stuck' | 'bad'.
  propagate(grid, seeds) {
    const { w, h } = this;
    const total = h + w;
    const queue = seeds ? seeds.slice() : Array.from({ length: total }, (_, i) => i);
    let qHead = 0;
    const inQueue = new Uint8Array(total);
    for (const li of queue) inQueue[li] = 1;
    const buf = this.buf;
    const changed = this.changedBuf;
    while (qHead < queue.length) {
      const li = queue[qHead++];
      inQueue[li] = 0;
      const isRow = li < h;
      const idx = isRow ? li : li - h;
      const clue = isRow ? this.rows[idx] : this.cols[idx];
      const n = isRow ? w : h;
      this.readLine(grid, isRow, idx, buf);
      const sub = buf.subarray(0, n);
      const res = solveLine(sub, clue);
      if (res === -1) return 'bad';
      if (res === 1) {
        const nChanged = this.writeLine(grid, isRow, idx, sub, changed);
        for (let t = 0; t < nChanged; t++) {
          const cross = isRow ? h + changed[t] : changed[t];
          if (!inQueue[cross]) {
            queue.push(cross);
            inQueue[cross] = 1;
          }
        }
      }
    }
    return this.isSolved(grid) ? 'solved' : 'stuck';
  }

  // The line with the fewest consistent placements (at least 2), among lines
  // that still have unknown cells. Returns { isRow, idx, count } or null.
  pickBranch(grid) {
    const { w, h } = this;
    const buf = this.buf;
    let best = null;
    for (let li = 0; li < h + w; li++) {
      const isRow = li < h;
      const idx = isRow ? li : li - h;
      const clue = isRow ? this.rows[idx] : this.cols[idx];
      const n = isRow ? w : h;
      this.readLine(grid, isRow, idx, buf);
      const sub = buf.subarray(0, n);
      let unknown = 0;
      for (let i = 0; i < n; i++) if (sub[i] === UNKNOWN) unknown++;
      if (unknown === 0) continue;
      const count = countPlacements(sub, clue, PROBE_MAX_PLACEMENTS + 1);
      if (count >= 2 && (!best || count < best.count)) {
        best = { isRow, idx, count };
        if (count === 2) break;
      }
    }
    return best;
  }

  // Probe the most constrained line: try each placement, propagate, and keep
  // the survivors. Returns:
  //   { status: 'solved', grid }  — a placement solved the puzzle outright
  //   { status: 'dead' }          — every placement contradicts
  //   { status: 'progress' }      — forced cells were applied (grid is at a
  //                                 fixed point again)
  //   { status: 'none' }          — no line worth probing / no progress
  probeLine(grid) {
    const branch = this.pickBranch(grid);
    if (!branch || branch.count > PROBE_MAX_PLACEMENTS) return { status: 'none' };
    const { w, h } = this;
    const n = branch.isRow ? w : h;
    const buf = new Int8Array(n);
    this.readLine(grid, branch.isRow, branch.idx, buf);
    const clue = branch.isRow ? this.rows[branch.idx] : this.cols[branch.idx];
    const placements = [];
    enumeratePlacements(buf, clue, placements, 0, 0, []);
    if (placements.length !== branch.count) return { status: 'none' };

    const survivors = [];
    for (const placement of placements) {
      const next = grid.slice();
      const line = new Int8Array(n).fill(EMPTY);
      for (const [s, len] of placement) {
        for (let j = s; j < s + len; j++) line[j] = FILLED;
      }
      const nChanged = this.writeLine(next, branch.isRow, branch.idx, line, this.changedBuf);
      const seeds = [];
      this.crossSeeds(branch.isRow, branch.idx, this.changedBuf, nChanged, seeds);
      const st = this.propagate(next, seeds);
      if (st === 'solved') return { status: 'solved', grid: next };
      if (st === 'stuck') survivors.push(next);
    }
    if (survivors.length === 0) return { status: 'dead' };
    if (survivors.length === 1) {
      grid.set(survivors[0]);
      return { status: 'progress' };
    }
    // Force every cell all survivors agree on (and that is known).
    let forced = 0;
    const seeds = [];
    for (let i = 0; i < w * h; i++) {
      if (grid[i] !== UNKNOWN) continue;
      const v = survivors[0][i];
      if (v === UNKNOWN) continue;
      let agree = true;
      for (let s = 1; s < survivors.length; s++) {
        if (survivors[s][i] !== v) { agree = false; break; }
      }
      if (agree) {
        grid[i] = v;
        forced++;
        const r = (i / w) | 0;
        const c = i % w;
        seeds.push(r, h + c);
      }
    }
    if (forced === 0) return { status: 'none' };
    const st = this.propagate(grid, seeds);
    if (st === 'solved') return { status: 'solved', grid };
    if (st === 'bad') return { status: 'dead' };
    return { status: 'progress' };
  }

  // Single-cell probing: for each unknown cell, try it filled and empty; a
  // value that contradicts forces the opposite. Repeats until a full pass
  // forces nothing, or a pass yields too few forced cells per probe (loose
  // puzzles, where probing is wasted work). The grid stays at a fixed point
  // throughout. Bounded by PROBE_BUDGET probe evaluations per puzzle (work,
  // not clock).
  // Returns { status: 'solved', grid } | { status: 'dead' } |
  //         { status: 'progress' } | { status: 'none' }.
  probeCells(grid) {
    const { w, h } = this;
    let anyProgress = false;
    for (;;) {
      let forcedThisPass = 0;
      const probesAtPassStart = this.probesUsed;
      let unkBefore = 0;
      for (let q = 0; q < w * h; q++) if (grid[q] === UNKNOWN) unkBefore++;
      for (let i = 0; i < w * h; i++) {
        if (grid[i] !== UNKNOWN) continue;
        if (this.probesUsed >= PROBE_BUDGET) {
          return anyProgress ? { status: 'progress' } : { status: 'none' };
        }
        const r = (i / w) | 0;
        const c = i % w;
        for (const value of [FILLED, EMPTY]) {
          this.probesUsed++;
          const next = grid.slice();
          next[i] = value;
          const st = this.propagate(next, [r, h + c]);
          if (st === 'solved') return { status: 'solved', grid: next };
          if (st === 'bad') {
            const opposite = value === FILLED ? EMPTY : FILLED;
            grid[i] = opposite;
            const st2 = this.propagate(grid, [r, h + c]);
            if (st2 === 'solved') return { status: 'solved', grid };
            if (st2 === 'bad') return { status: 'dead' };
            forcedThisPass++;
            anyProgress = true;
            break; // cell is known now; move on
          }
        }
      }
      if (forcedThisPass === 0) break;
      // Yield rule: count every cell the pass resolved (directly forced plus
      // cascade), not just directly forced cells. If the pass spent too many
      // probes per resolved cell, further passes will not pay off; stop.
      let unkAfter = 0;
      for (let q = 0; q < w * h; q++) if (grid[q] === UNKNOWN) unkAfter++;
      const resolvedThisPass = unkBefore - unkAfter;
      const probesThisPass = this.probesUsed - probesAtPassStart;
      if (resolvedThisPass * PROBE_YIELD < probesThisPass) break;
    }
    return anyProgress ? { status: 'progress' } : { status: 'none' };
  }

  // Depth-first search. seeds: lines to start propagation from (null = all).
  // Returns a solved grid, or null.
  search(grid, seeds, depth) {
    let st = this.propagate(grid, seeds ?? null);
    if (st === 'bad') return null;
    if (st === 'solved') return grid;

    // Probe once at shallow depths (it iterates to a fixpoint internally).
    // Whole-line placement probing runs only at the root: deeper down it is
    // mostly an expensive contradiction check (each placement triggers a
    // multi-line propagate cascade), while plain cell branching prunes the
    // same dead ends far more cheaply.
    if (depth <= CELL_PROBE_MAX_DEPTH) {
      const cp = this.probeCells(grid);
      if (cp.status === 'solved') return cp.grid;
      if (cp.status === 'dead') return null;
    }
    if (depth === 0) {
      for (;;) {
        const pr = this.probeLine(grid);
        if (pr.status === 'solved') return pr.grid;
        if (pr.status === 'dead') return null;
        if (pr.status === 'none') break;
      }
    }

    if (++this.nodes > this.nodeLimit) { this.aborted = true; return null; }

    const branch = this.pickBranch(grid);
    if (!branch) return null; // should not happen when stuck

    const { w, h } = this;
    const n = branch.isRow ? w : h;
    const buf = new Int8Array(n);
    this.readLine(grid, branch.isRow, branch.idx, buf);
    const clue = branch.isRow ? this.rows[branch.idx] : this.cols[branch.idx];

    if (branch.count <= BRANCH_MAX_PLACEMENTS) {
      // Branch on whole-line placements.
      const placements = [];
      enumeratePlacements(buf, clue, placements, 0, 0, []);
      for (const placement of placements) {
        const next = grid.slice();
        const line = new Int8Array(n).fill(EMPTY);
        for (const [s, len] of placement) {
          for (let j = s; j < s + len; j++) line[j] = FILLED;
        }
        const nChanged = this.writeLine(next, branch.isRow, branch.idx, line, this.changedBuf);
        const seeds = [];
        this.crossSeeds(branch.isRow, branch.idx, this.changedBuf, nChanged, seeds);
        const solved = this.search(next, seeds, depth + 1);
        if (solved) return solved;
        if (this.aborted) return null;
      }
      return null;
    }

    // Branch on one cell of the line: the one with the most balanced
    // filled/empty split across the line's placements; try the majority
    // value first.
    const total = countFillPerCell(buf, clue, 1000000);
    let bestCell = -1;
    let bestScore = -1;
    let bestFill = 0;
    for (let i = 0; i < n; i++) {
      if (buf[i] !== UNKNOWN) continue;
      const f = FILL_CNT[i];
      const score = Math.min(f, total - f);
      if (score > bestScore) { bestScore = score; bestCell = i; bestFill = f; }
    }
    if (bestCell === -1) return null;
    const order = bestFill * 2 >= total ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const value of order) {
      const next = grid.slice();
      const line = buf.slice();
      line[bestCell] = value;
      const nChanged = this.writeLine(next, branch.isRow, branch.idx, line, this.changedBuf);
      const seeds = [];
      this.crossSeeds(branch.isRow, branch.idx, this.changedBuf, nChanged, seeds);
      const solved = this.search(next, seeds, depth + 1);
      if (solved) return solved;
      if (this.aborted) return null;
    }
    return null;
  }

  solve() {
    const grid = new Uint8Array(this.w * this.h);
    const solved = this.search(grid, null, 0);
    return solved ?? grid;
  }
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

function gridText(puzzle, grid) {
  const lines = [];
  for (let r = 0; r < puzzle.h; r++) {
    let row = '';
    for (let c = 0; c < puzzle.w; c++) {
      row += grid[r * puzzle.w + c] === FILLED ? '#' : '.';
    }
    lines.push(row);
  }
  return lines.join('\n') + '\n';
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
  const solver = new Solver(puzzle);
  const grid = solver.solve();
  if (process.env.MAKEFUN_DEBUG) {
    let unknown = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unknown++;
    console.error(id, 'nodes=' + solver.nodes, 'aborted=' + solver.aborted, 'unknown=' + unknown, 'probes=' + solver.probesUsed);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), gridText(puzzle, grid));
}
