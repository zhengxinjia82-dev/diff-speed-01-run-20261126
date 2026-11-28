// diff-speed-01: a faster drop-in for makefun-diff 1.0.0.
//
// Written from scratch for this bounty. The reference answers makefun-diff's
// exact patch for every input, and this module returns the same answer by the
// same rule, only faster. The rule, in short: cut each text into lines after
// every "\n" (a last line without one is a line too), keep the common prefix,
// then the common suffix of what is left, run Myers's greedy search between
// them (furthest into the old text on each diagonal, the deletion when a
// deletion and an insertion reach the same point, no edge pruning, every equal
// run followed as far as it goes), and format the patch with up to 3 kept
// lines around each change run, runs at most 6 kept lines apart sharing a
// hunk.
//
// Speed comes from three changes of representation, none of which changes the
// rule:
//  1. every distinct line is interned to a small integer id, once per case,
//     so line equality is an integer compare and the search never touches a
//     string;
//  2. the search runs in WebAssembly (diff.wasm, compiled from diff.ts with
//     AssemblyScript): the same greedy search on raw memory, with the whole
//     V trace in one flat region and no allocation per step (the reference
//     builds a linked path object per step, which is where its time goes);
//  3. the edit script is recovered by walking the V trace backwards with the
//     same tie-break the forward search used, so the script is the forward
//     search's own first path to both ends, not a re-derived one.
//
// The pure-JS search below (myersRuns) is the fallback: it runs when the
// WASM module cannot load, or when the edit distance outgrows the WASM
// module's V region. It is the same algorithm, so either path returns the
// same runs.

import { readFileSync } from 'node:fs';

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** A V entry no path reached; far below any real position, so +1 cannot wrap. */
const SENTINEL = -1000000000;

/** The WASM module's fixed memory map (bytes), matching diff.ts. */
const WASM_A_PTR = 0x100000;
const WASM_B_PTR = 0x180000;
const WASM_OUT_PTR = 0x200000;
const WASM_KINDS = ['=', '-', '+'];

/** The loaded WASM instance, or null when it could not load (JS fallback). */
let wasm = null;
try {
  const bytes = readFileSync(new URL('./diff.wasm', import.meta.url));
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {});
  wasm = { memory: inst.exports.memory, myers: inst.exports.myers };
} catch {
  wasm = null;
}

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = [];
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Fill ids[i] with the id of lines[i], sharing one map for both texts. */
function intern(lines, ids, map) {
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    let id = map.get(s);
    if (id === undefined) {
      id = map.size;
      map.set(s, id);
    }
    ids[i] = id;
  }
}

/**
 * The edit script's runs for the interned middle slices, via the WASM
 * module. Returns null when the module is unavailable or the edit distance
 * outgrows its V region (the caller falls back to the JS search).
 */
function wasmMyers(a, b) {
  if (wasm === null) return null;
  const mem = wasm.memory.buffer;
  new Int32Array(mem, WASM_A_PTR, a.length).set(a);
  new Int32Array(mem, WASM_B_PTR, b.length).set(b);
  const nruns = wasm.myers(a.length, b.length);
  if (nruns < 0) return null;
  // Re-read the buffer: myers() may have grown the memory, which detaches
  // the buffer the views above were built on.
  const flat = new Int32Array(wasm.memory.buffer, WASM_OUT_PTR, nruns * 2);
  const runs = [];
  for (let i = 0; i < nruns; i++) runs.push({ kind: WASM_KINDS[flat[i * 2]], count: flat[i * 2 + 1] });
  return runs;
}

/**
 * Myers's greedy search on the interned middle slices, returning the edit
 * script's runs [{ kind, count }] in order. Positions are counts of lines
 * consumed (x old, y new, y = x - k); V[d][k] holds the furthest x reached
 * after d edits and its snake, or SENTINEL when that diagonal was never
 * reached. V lives in one flat array, row d at offset d*d with length 2d+1.
 */
function myersRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];

  let cap = 1024;
  let V = new Int32Array((cap + 1) * (cap + 1));
  V.fill(SENTINEL);

  // d = 0: the opening snake on diagonal 0.
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  V[0] = x;
  if (x >= n && y >= m) return [];

  let D = -1;
  let kStar = 0;
  for (let d = 1; ; d++) {
    if (d > cap) {
      const next = cap * 2;
      const grown = new Int32Array((next + 1) * (next + 1));
      grown.fill(SENTINEL);
      grown.set(V);
      V = grown;
      cap = next;
    }
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    // Row d-1, read left to right: V[d-1][k-1] at prev + k + d - 2,
    // V[d-1][k+1] at prev + k + d, V[d][k] at base + k + d; each advances
    // by 2 as k advances by 2. The edge diagonals have one candidate only.
    for (let k = -d, iDown = prev - 2, iUp = prev, iWrite = base; k <= d; k += 2, iDown += 2, iUp += 2, iWrite += 2) {
      const vDown = k > -d ? V[iDown] : SENTINEL;
      const vUp = k < d ? V[iUp] : SENTINEL;
      const canRemove = vDown !== SENTINEL && vDown < n;
      const canAdd = vUp !== SENTINEL && vUp - (k + 1) < m;
      if (!canRemove && !canAdd) {
        V[iWrite] = SENTINEL;
        continue;
      }
      // Further into the old text wins; the deletion wins a tie.
      let nx = canRemove && (!canAdd || vDown + 1 >= vUp) ? vDown + 1 : vUp;
      let ny = nx - k;
      // The snake: every equal run followed as far as it goes, four lines
      // at a time while it holds, then one at a time to its end.
      while (nx + 4 <= n && ny + 4 <= m && a[nx] === b[ny] && a[nx + 1] === b[ny + 1] && a[nx + 2] === b[ny + 2] && a[nx + 3] === b[ny + 3]) {
        nx += 4;
        ny += 4;
      }
      while (nx < n && ny < m && a[nx] === b[ny]) {
        nx++;
        ny++;
      }
      V[iWrite] = nx;
      if (nx >= n && ny >= m) {
        D = d;
        kStar = k;
        break;
      }
    }
    if (D >= 0) break;
  }

  // Walk the trace backwards from (D, kStar) at (n, m). At each step the
  // edit is the one the forward search took, decided from V[d-1] with the
  // same guards and the same tie-break; the snake above it is the gap
  // between the post-snake point and the pre-snake point the edit starts
  // from, which is exact where a blind walk-back over equal lines is not
  // (a snake can end because a text ran out, not because lines differ).
  const ops = [];
  let d = D;
  let k = kStar;
  x = n;
  while (d > 0) {
    const prev = (d - 1) * (d - 1);
    const vDown = k > -d ? V[prev + (k - 1) + (d - 1)] : SENTINEL;
    const vUp = k < d ? V[prev + (k + 1) + (d - 1)] : SENTINEL;
    const canRemove = vDown !== SENTINEL && vDown < n;
    const canAdd = vUp !== SENTINEL && vUp - (k + 1) < m;
    if (canRemove && (!canAdd || vDown + 1 >= vUp)) {
      const xPre = vDown + 1;
      if (x > xPre) ops.push({ kind: KEEP, count: x - xPre });
      ops.push({ kind: DELETE, count: 1 });
      x = vDown;
      k = k - 1;
    } else {
      const xPre = vUp;
      if (x > xPre) ops.push({ kind: KEEP, count: x - xPre });
      ops.push({ kind: INSERT, count: 1 });
      x = vUp;
      k = k + 1;
    }
    d--;
  }
  // The opening snake, from (0, 0) to the point d = 0 left behind.
  if (x > 0) ops.push({ kind: KEEP, count: x });

  ops.reverse();
  const runs = [];
  for (const op of ops) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === op.kind) last.count += op.count;
    else runs.push({ kind: op.kind, count: op.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch of the two texts' line arrays under the given edit runs. */
function formatPatch(aLines, bLines, runs) {
  const n = aLines.length;
  const m = bLines.length;

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, aLines[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input, faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;
  const map = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  intern(aLines, a, map);
  intern(bLines, b, map);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  const midRuns = wasmMyers(midA, midB) ?? myersRuns(midA, midB);
  for (const r of midRuns) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  return formatPatch(aLines, bLines, runs);
}
