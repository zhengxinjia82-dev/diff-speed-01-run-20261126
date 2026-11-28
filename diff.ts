// diff.ts — Myers core for diff-speed-01, compiled to WASM with AssemblyScript.
//
// The JS side tokenizes the two texts and interns every distinct line to a
// small integer id (strings live in JS, where a Map is cheap); this module
// runs Myers's greedy search on the id arrays and returns the edit runs.
// The patch is formatted back in JS. The search is the same rule as
// makefun-diff 1.0.0 — furthest into the old text on each diagonal, the
// deletion when a deletion and an insertion reach the same point, no edge
// pruning, every equal run followed as far as it goes — so the script it
// returns is the reference's own first path to both ends, only found with
// raw memory access and no allocation per step.
//
// Memory map (bytes), fixed so the JS side can write the inputs directly:
//   a[] (old ids)  at A_PTR, room for A_MAX lines
//   b[] (new ids)  at B_PTR, room for B_MAX lines
//   out[] (runs)   at OUT_PTR, room for OUT_MAX runs, each (kind, count)
//   scratch (reversed ops) at SCRATCH_PTR, room for SCRATCH_MAX ops
//   V trace        at V_BASE, growing upward; row d at V_BASE + d*d*4.
// The JS side writes a/b, calls myers(n, m), and reads the runs from OUT_PTR.
//
// Kinds: KEEP 0, DELETE 1, INSERT 2. myers returns the run count, or -1 when
// the edit distance outgrows the V region (the caller falls back to JS).

const SENTINEL: i32 = -1000000000;
const KEEP: i32 = 0;
const DELETE: i32 = 1;
const INSERT: i32 = 2;

export const A_PTR: i32 = 0x100000;
export const B_PTR: i32 = 0x180000;
export const OUT_PTR: i32 = 0x200000;
const SCRATCH_PTR: i32 = 0x280000;
const V_BASE: i32 = 0x1000000; // 16 MiB

let vCap: i32 = 0;

/** Grow linear memory so the V region holds rows up to cap. */
function vEnsure(cap: i32): void {
  if (cap <= vCap) return;
  const bytes: i32 = (cap + 1) * (cap + 1) * 4;
  const end: i32 = V_BASE + bytes;
  const pages: i32 = (end + 65535) >> 16;
  const cur: i32 = memory.size();
  if (pages > cur) {
    if (memory.grow(pages - cur) < 0) unreachable();
  }
  vCap = cap;
}

/** Myers's greedy search on the ids at A_PTR/B_PTR; returns the run count, or -1. */
export function myers(n: i32, m: i32): i32 {
  if (n == 0 && m == 0) return 0;
  let cap: i32 = 4096;
  vEnsure(cap);

  // d = 0: the opening snake on diagonal 0.
  let x: i32 = 0;
  let y: i32 = 0;
  while (x < n && y < m && load<i32>(A_PTR + x * 4) == load<i32>(B_PTR + y * 4)) {
    x++;
    y++;
  }
  store<i32>(V_BASE, x);
  if (x >= n && y >= m) return 0;

  let D: i32 = -1;
  let kStar: i32 = 0;
  for (let d: i32 = 1; ; d++) {
    if (d > cap) {
      cap *= 2;
      if (cap > 8192) return -1;
      vEnsure(cap);
    }
    const base: i32 = d * d;
    const prev: i32 = (d - 1) * (d - 1);
    for (let k: i32 = -d, iDown: i32 = prev - 2, iUp: i32 = prev, iWrite: i32 = base; k <= d; k += 2, iDown += 2, iUp += 2, iWrite += 2) {
      const vDown: i32 = k > -d ? load<i32>(V_BASE + iDown * 4) : SENTINEL;
      const vUp: i32 = k < d ? load<i32>(V_BASE + iUp * 4) : SENTINEL;
      const canRemove: bool = vDown != SENTINEL && vDown < n;
      const canAdd: bool = vUp != SENTINEL && vUp - (k + 1) < m;
      if (!canRemove && !canAdd) {
        store<i32>(V_BASE + iWrite * 4, SENTINEL);
        continue;
      }
      // Further into the old text wins; the deletion wins a tie.
      let nx: i32 = canRemove && (!canAdd || vDown + 1 >= vUp) ? vDown + 1 : vUp;
      let ny: i32 = nx - k;
      // The snake: every equal run followed as far as it goes, four ids at
      // a time with SIMD while it holds, then one at a time to its end.
      while (nx + 4 <= n && ny + 4 <= m) {
        const va: v128 = v128.load(A_PTR + nx * 4);
        const vb: v128 = v128.load(B_PTR + ny * 4);
        if (!i32x4.all_true(i32x4.eq(va, vb))) break;
        nx += 4;
        ny += 4;
      }
      while (nx < n && ny < m && load<i32>(A_PTR + nx * 4) == load<i32>(B_PTR + ny * 4)) {
        nx++;
        ny++;
      }
      store<i32>(V_BASE + iWrite * 4, nx);
      if (nx >= n && ny >= m) {
        D = d;
        kStar = k;
        break;
      }
    }
    if (D >= 0) break;
  }

  // Walk the trace backwards from (D, kStar) at (n, m), collecting the ops
  // in reverse into scratch. The edit at each step is the one the forward
  // search took, decided from V[d-1] with the same guards and tie-break;
  // the snake above it is the gap between the post-snake point and the
  // pre-snake point the edit starts from.
  let nops: i32 = 0;
  let d: i32 = D;
  let k: i32 = kStar;
  x = n;
  while (d > 0) {
    const prev: i32 = (d - 1) * (d - 1);
    const vDown: i32 = k > -d ? load<i32>(V_BASE + (prev + (k - 1) + (d - 1)) * 4) : SENTINEL;
    const vUp: i32 = k < d ? load<i32>(V_BASE + (prev + (k + 1) + (d - 1)) * 4) : SENTINEL;
    const canRemove: bool = vDown != SENTINEL && vDown < n;
    const canAdd: bool = vUp != SENTINEL && vUp - (k + 1) < m;
    if (canRemove && (!canAdd || vDown + 1 >= vUp)) {
      const xPre: i32 = vDown + 1;
      if (x > xPre) {
        store<i32>(SCRATCH_PTR + nops * 8, KEEP);
        store<i32>(SCRATCH_PTR + nops * 8 + 4, x - xPre);
        nops++;
      }
      store<i32>(SCRATCH_PTR + nops * 8, DELETE);
      store<i32>(SCRATCH_PTR + nops * 8 + 4, 1);
      nops++;
      x = vDown;
      k = k - 1;
    } else {
      const xPre: i32 = vUp;
      if (x > xPre) {
        store<i32>(SCRATCH_PTR + nops * 8, KEEP);
        store<i32>(SCRATCH_PTR + nops * 8 + 4, x - xPre);
        nops++;
      }
      store<i32>(SCRATCH_PTR + nops * 8, INSERT);
      store<i32>(SCRATCH_PTR + nops * 8 + 4, 1);
      nops++;
      x = vUp;
      k = k + 1;
    }
    d--;
  }
  // The opening snake, from (0, 0) to the point d = 0 left behind.
  if (x > 0) {
    store<i32>(SCRATCH_PTR + nops * 8, KEEP);
    store<i32>(SCRATCH_PTR + nops * 8 + 4, x);
    nops++;
  }

  // Reverse-merge the ops into runs at OUT_PTR.
  let runs: i32 = 0;
  for (let i: i32 = nops - 1; i >= 0; i--) {
    const kind: i32 = load<i32>(SCRATCH_PTR + i * 8);
    const cnt: i32 = load<i32>(SCRATCH_PTR + i * 8 + 4);
    if (runs > 0 && load<i32>(OUT_PTR + (runs - 1) * 8) == kind) {
      const prevCnt: i32 = load<i32>(OUT_PTR + (runs - 1) * 8 + 4);
      store<i32>(OUT_PTR + (runs - 1) * 8 + 4, prevCnt + cnt);
    } else {
      store<i32>(OUT_PTR + runs * 8, kind);
      store<i32>(OUT_PTR + runs * 8 + 4, cnt);
      runs++;
    }
  }
  return runs;
}
