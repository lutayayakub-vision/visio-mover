/**
 * Motion certification for temporal object removal (Stage 2, M4 fix 2).
 *
 * Temporal reconstruction assumes the background moves like ONE rigid shift (a still or panning camera): it aligns other frames to the
 * current one with a single translation and takes a median. Zoom, rotation and depth parallax break that assumption, and a mild version of
 * them is invisible between two neighbouring frames (a 1.08x zoom over 3 s moves the picture by well under a pixel per frame) yet adds up over
 * the +-45 frames a plate is built from. So the certificate does not look at neighbouring frames only: it measures what reconstruction depends on.
 *
 *   1. pairwise global translation between consecutive frames (sub-pixel), chained into a camera path C(t);
 *   2. for anchor frames i and later frames j = i + lag (lag up to the plate window), the picture is aligned with the chained translation and every
 *      textured block outside the object is matched again on its own. If the scene really is one rigid shift, all blocks agree with it. The
 *      disagreement is the misalignment the plate would contain:
 *         spread = 90th percentile of |block displacement - median block displacement|,   drift = |median - chained shift|   (full-resolution pixels)
 *   3. the largest spread/drift over all measured pairs is compared with calibrated limits (see tests/video-cleanup/motion_calibration.json).
 *
 * Works on a low-resolution, full-scene gray copy of the range (about 320 px wide), so a small working area never starves the measurement.
 * Pure functions, no DOM: runs in a worker and under tsx.
 */

export type Gray = Uint8Array;
export type MotionCause = "ok" | "zoom" | "rotation" | "zoom_rotation" | "parallax" | "fractional_pan" | "unmeasurable";
export type CertOptions = {
  /** full-resolution pixels per analysis pixel (the frames are downscaled by this) */
  scale: number;
  fps?: number;
  lags?: number[];            // default [8, 24, 45] (the plate uses frames up to 45 away)
  anchorEvery?: number;       // default 5
  block?: number;             // default 16 analysis px
  searchPair?: number;        // default 8: pairwise global search radius, analysis px
  searchRes?: number;         // default 5: residual search radius per block, analysis px
  flatSd?: number;            // default 3: blocks with less texture carry no motion information
  minBlocks?: number;         // default 6
  spreadMaxPx?: number;       // full-res px; default LIMITS.spreadMaxPx
  driftMaxPx?: number;        // full-res px; default LIMITS.driftMaxPx
  /** area whose motion matters (analysis px); blocks inside it decide, all blocks are used when it holds too few */
  focus?: { x0: number; y0: number; x1: number; y1: number };
  /** frames can only be compared inside a shot: cut frames (index t means a cut between t-1 and t) */
  shouldCancel?: () => boolean;
  onProgress?: (fraction: number) => void;
  /** re-certify a suggested sub-range on its own and shrink it until it passes (default true); the sampled pairs of the full analysis cannot pin down exactly where a problem starts */
  verifyRange?: boolean;
};
/** calibrated in tests/video-cleanup-motion.test.ts (labelled sweep); see motion_calibration.json */
export const LIMITS = { spreadMaxPx: 1.0, driftMaxPx: 2.0 };

export type PairResult = { i: number; j: number; spread: number; drift: number; blocks: number; saturated: number; ok: boolean };
export type MotionFit = { zoomTotal: number; rotationRad: number; affineResidual: number };
export type Certificate = {
  ok: boolean; cause: MotionCause;
  /** worst pair, full-res px */
  spread: number; drift: number; worstPair: { i: number; j: number } | null;
  pairs: PairResult[]; cuts: number[]; unmeasurablePairs: number; flat: boolean;
  fit: (MotionFit & { lag: number }) | null;
  /** camera translation speed over the worst pair, full-res px per frame (for messages) */
  panSpeed: number;
  /** longest range of frames (inclusive, relative to the analysed range) in which no measured pair fails; null when shorter than minSafeFrames */
  safeRange: { start: number; end: number } | null;
  path: Array<{ x: number; y: number }>;      // chained camera translation, full-res px
  ms: number;
};
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
export class CertCancelled extends Error { constructor() { super("cancelled"); this.name = "CertCancelled"; } }

// ───────────────────────── helpers ─────────────────────────
const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y), n = s.length; return n & 1 ? s[n >> 1] : (s[(n >> 1) - 1] + s[n >> 1]) / 2; };
const pct = (a: number[], p: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };

function half(g: Gray, w: number, h: number, ok: Uint8Array): { g: Float32Array; ok: Uint8Array; w: number; h: number } {
  const w2 = w >> 1, h2 = h >> 1, o = new Float32Array(w2 * h2), k = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const a = (2 * y) * w + 2 * x, b = a + w;
    o[y * w2 + x] = (g[a] + g[a + 1] + g[b] + g[b + 1]) / 4;
    k[y * w2 + x] = ok[a] & ok[a + 1] & ok[b] & ok[b + 1];
  }
  return { g: o, ok: k, w: w2, h: h2 };
}
function sadShift(a: ArrayLike<number>, b: ArrayLike<number>, okA: Uint8Array, okB: Uint8Array, w: number, h: number, dx: number, dy: number, stride: number): number {
  // mean |b(p) - a(p + d)| over pixels usable in both; Infinity when too few overlap
  let s = 0, n = 0;
  const ys = Math.max(0, -dy), ye = Math.min(h, h - dy), xs = Math.max(0, -dx), xe = Math.min(w, w - dx);
  for (let y = ys; y < ye; y += stride) {
    const r = y * w, r2 = (y + dy) * w + dx;
    for (let x = xs; x < xe; x += stride) { const i = r + x, j = r2 + x; if (okB[i] && okA[j]) { const d = b[i] - a[j]; s += d < 0 ? -d : d; n++; } }
  }
  return n >= 300 ? s / n : Infinity;
}
/** mean squared difference (SSD: a parabola through its minimum gives an unbiased sub-pixel position, SAD does not) of one block of b (at bx,by) against a at an integer offset; Infinity when the match leaves the frame or too much is masked */
function blockSad(a: Gray, b: Gray, okA: Uint8Array, okB: Uint8Array, w: number, h: number, bx: number, by: number, B: number, dx: number, dy: number): number {
  if (bx + dx < 0 || by + dy < 0 || bx + dx + B > w || by + dy + B > h) return Infinity;
  let s = 0, n = 0;
  for (let y = 0; y < B; y++) { const i0 = (by + y) * w + bx, j0 = (by + y + dy) * w + bx + dx; for (let x = 0; x < B; x++) if (okB[i0 + x] && okA[j0 + x]) { const d = b[i0 + x] - a[j0 + x]; s += d * d; n++; } }
  return n >= 0.8 * B * B ? s / n : Infinity;
}
/** sensor/compression noise of a frame (grey levels, analysis resolution): Immerkaer's Laplacian estimator per block, lower quartile so textured blocks do not inflate it */
export function estimateNoise(g: Gray, ok: Uint8Array, w: number, h: number, B = 16): number {
  const vals: number[] = [];
  for (let by = 0; by + B <= h; by += B) for (let bx = 0; bx + B <= w; bx += B) {
    let sum = 0, n = 0, bad = false;
    for (let y = Math.max(1, by); y < Math.min(h - 1, by + B) && !bad; y++) for (let x = Math.max(1, bx); x < Math.min(w - 1, bx + B); x++) {
      const i = y * w + x; if (!ok[i]) { bad = true; break; }
      sum += Math.abs(4 * g[i] - 2 * (g[i - 1] + g[i + 1] + g[i - w] + g[i + w]) + g[i - w - 1] + g[i - w + 1] + g[i + w - 1] + g[i + w + 1]); n++;
    }
    if (!bad && n) vals.push(sum / n * Math.sqrt(Math.PI / 2) / 6);
  }
  if (!vals.length) return 0; vals.sort((a, b) => a - b); return vals[Math.floor(vals.length * 0.25)];
}

function blockStats(g: Gray, ok: Uint8Array, w: number, bx: number, by: number, B: number, noise = 0): { valid: boolean; sd: number } {
  let n = 0, s = 0, s2 = 0;
  for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) { const i = (by + y) * w + bx + x; if (ok[i]) { n++; const v = g[i]; s += v; s2 += v * v; } }
  if (n < 0.8 * B * B) return { valid: false, sd: 0 };
  const m = s / n; return { valid: true, sd: Math.sqrt(Math.max(0, s2 / n - m * m - noise * noise)) };   // signal contrast: the noise variance is taken out
}

/** measures one block's displacement around an integer start offset (sx, sy) with search radius R; sub-pixel by parabola. null when unmatched. */
function matchBlock(a: Gray, b: Gray, okA: Uint8Array, okB: Uint8Array, w: number, h: number, bx: number, by: number, B: number, sx: number, sy: number, R: number): { dx: number; dy: number; saturated: boolean } | null {
  // the whole search window must lie inside the frame: a block whose true match left the picture would otherwise latch onto a false one at the window edge
  if (bx + sx - R < 0 || by + sy - R < 0 || bx + sx + B + R > w || by + sy + B + R > h) return null;
  // a block must be comparable at the expected shift itself; otherwise the object's masks hide part of the true match and a wrong shift with more overlap would win
  if (blockSad(a, b, okA, okB, w, h, bx, by, B, sx, sy) === Infinity) return null;
  const n = 2 * R + 1, cost = new Float64Array(n * n).fill(Infinity);
  let best = Infinity, bi = -1;
  for (let oy = -R; oy <= R; oy++) for (let ox = -R; ox <= R; ox++) {
    const c = blockSad(a, b, okA, okB, w, h, bx, by, B, sx + ox, sy + oy); cost[(oy + R) * n + ox + R] = c;
    if (c < best - 1e-9) { best = c; bi = (oy + R) * n + ox + R; }
  }
  if (bi < 0) return null;
  const oy = Math.floor(bi / n) - R, ox = (bi % n) - R, sat = Math.abs(ox) === R || Math.abs(oy) === R;
  const r = refineLK(a, b, okA, okB, w, h, bx, by, B, sx + ox, sy + oy);
  return { dx: r ? r[0] : sx + ox, dy: r ? r[1] : sy + oy, saturated: sat };
}
/** Lucas-Kanade refinement of a block displacement from an integer start (u, v up to +-1): unbiased for fractional shifts, unlike a parabola through matching costs */
function refineLK(a: Gray, b: Gray, okA: Uint8Array, okB: Uint8Array, w: number, h: number, bx: number, by: number, B: number, ix: number, iy: number): [number, number] | null {
  let u = 0, v = 0;
  const samp = (x: number, y: number) => { const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, i = y0 * w + x0; return (a[i] * (1 - fx) + a[i + 1] * fx) * (1 - fy) + (a[i + w] * (1 - fx) + a[i + w + 1] * fx) * fy; };
  for (let it = 0; it < 4; it++) {
    let gxx = 0, gxy = 0, gyy = 0, bxv = 0, byv = 0, n = 0;
    for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
      const px = bx + x, py = by + y, i = py * w + px; if (!okB[i]) continue;
      const qx = px + ix + u, qy = py + iy + v;
      if (qx < 1 || qy < 1 || qx > w - 3 || qy > h - 3) return null;
      const j = Math.round(qy) * w + Math.round(qx); if (!okA[j]) continue;
      const gx = (samp(qx + 1, qy) - samp(qx - 1, qy)) / 2, gy = (samp(qx, qy + 1) - samp(qx, qy - 1)) / 2, e = b[i] - samp(qx, qy);
      gxx += gx * gx; gxy += gx * gy; gyy += gy * gy; bxv += gx * e; byv += gy * e; n++;
    }
    if (n < 0.8 * B * B) return null;
    const det = gxx * gyy - gxy * gxy; if (det < 1e-3 * n) return u === 0 && v === 0 ? null : [ix + u, iy + v];
    const du = (gyy * bxv - gxy * byv) / det, dv = (gxx * byv - gxy * bxv) / det;
    u += du; v += dv; if (Math.abs(u) > 1.5 || Math.abs(v) > 1.5) return null;
    if (Math.abs(du) < 0.01 && Math.abs(dv) < 0.01) break;
  }
  return [ix + u, iy + v];
}

// ───────────────────────── pairwise global translation ─────────────────────────
type PairShift = { dx: number; dy: number; blocks: number; cut: number; measurable: boolean };
function pairShift(a: Gray, b: Gray, okA: Uint8Array, okB: Uint8Array, ha: ReturnType<typeof half>, hb: ReturnType<typeof half>, w: number, h: number, o: Required<Pick<CertOptions, "block" | "searchPair" | "flatSd" | "minBlocks">> & { noise?: number; focus?: CertOptions["focus"] }): PairShift {
  // integer global shift: coarse on half resolution, refine on full
  const Rc = Math.ceil(o.searchPair / 2);
  let bi = Infinity, cx = 0, cy = 0;
  for (let dy = -Rc; dy <= Rc; dy++) for (let dx = -Rc; dx <= Rc; dx++) { const c = sadShift(ha.g, hb.g, ha.ok, hb.ok, ha.w, ha.h, dx, dy, 1); if (c < bi - 1e-9) { bi = c; cx = dx; cy = dy; } }
  if (!isFinite(bi)) return { dx: 0, dy: 0, blocks: 0, cut: Infinity, measurable: false };
  let gx = 0, gy = 0, gc = Infinity;
  for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
    const tx = 2 * cx + ox, ty = 2 * cy + oy; if (Math.abs(tx) > o.searchPair || Math.abs(ty) > o.searchPair) continue;
    const c = sadShift(a, b, okA, okB, w, h, tx, ty, 2); if (c < gc - 1e-9 || (Math.abs(c - gc) <= 1e-9 && tx * tx + ty * ty < gx * gx + gy * gy)) { gc = c; gx = tx; gy = ty; }
  }
  if (gx !== 0 || gy !== 0) { const c0 = sadShift(a, b, okA, okB, w, h, 0, 0, 2); if (c0 <= gc * 1.03 + 0.15) { gx = 0; gy = 0; gc = c0; } }
  // blocks: refine to sub-pixel around the global integer shift, translation = median of the block displacements
  const B = o.block, dxs: number[] = [], dys: number[] = [];
  const tryBlocks = (inFocus: boolean) => {
    dxs.length = 0; dys.length = 0;
    for (let by = 0; by + B <= h; by += B) for (let bx = 0; bx + B <= w; bx += B) {
      if (inFocus && o.focus && (bx + B < o.focus.x0 || bx > o.focus.x1 || by + B < o.focus.y0 || by > o.focus.y1)) continue;
      const st = blockStats(b, okB, w, bx, by, B, o.noise); if (!st.valid || st.sd < o.flatSd) continue;
      const m = matchBlock(a, b, okA, okB, w, h, bx, by, B, gx, gy, 2); if (!m || m.saturated) continue;
      dxs.push(m.dx); dys.push(m.dy);
    }
  };
  tryBlocks(true); if (dxs.length < o.minBlocks) tryBlocks(false);
  // cut score: mismatch of 8x8 block means after the integer compensation (separates a different picture from noise)
  let cs = 0, cn = 0;
  for (let by = 0; by + 8 <= h; by += 8) for (let bx = 0; bx + 8 <= w; bx += 8) {
    if (bx + gx < 0 || by + gy < 0 || bx + gx + 8 > w || by + gy + 8 > h) continue;
    let sb = 0, sa = 0, good = true;
    for (let y = 0; y < 8 && good; y++) for (let x = 0; x < 8; x++) { const i = (by + y) * w + bx + x, j = (by + y + gy) * w + bx + x + gx; if (!okB[i] || !okA[j]) { good = false; break; } sb += b[i]; sa += a[j]; }
    if (good) { cs += Math.abs(sb - sa) / 64; cn++; }
  }
  const cut = cn > 12 ? cs / cn : Infinity;
  if (dxs.length < o.minBlocks) return { dx: gx, dy: gy, blocks: dxs.length, cut, measurable: false };
  return { dx: median(dxs), dy: median(dys), blocks: dxs.length, cut, measurable: true };
}

// ───────────────────────── the certificate ─────────────────────────
export function certifyMotion(frames: Gray[], w: number, h: number, masks: Array<Uint8Array | null>, opts: CertOptions): Certificate {
  const T0 = now();
  const o = { lags: [8, 24, 45], anchorEvery: 5, block: 16, searchPair: 8, searchRes: 5, flatSd: 3, minBlocks: 6, noise: 0 as number, minShot: 8, spreadMaxPx: LIMITS.spreadMaxPx, driftMaxPx: LIMITS.driftMaxPx, fps: 30, ...opts };
  const N = frames.length, S = o.scale, cancel = () => { if (o.shouldCancel?.()) throw new CertCancelled(); };
  const ok: Uint8Array[] = frames.map((_, t) => { const m = masks[t], k = new Uint8Array(w * h).fill(1); if (m) for (let i = 0; i < k.length; i++) if (m[i]) k[i] = 0; return k; });
  const hv = frames.map((f, t) => half(f, w, h, ok[t]));
  // blocks whose contrast is not clearly above the noise carry no motion information (matching noise against noise gives random shifts)
  const noiseSd = N ? estimateNoise(frames[N >> 1], ok[N >> 1], w, h, o.block) : 0;
  o.noise = noiseSd; o.flatSd = Math.max(o.flatSd, 1.5 * noiseSd);
  const empty = (flat: boolean): Certificate => ({ ok: true, cause: "ok", spread: 0, drift: 0, worstPair: null, pairs: [], cuts: [], unmeasurablePairs: 0, flat, fit: null, panSpeed: 0, safeRange: N ? { start: 0, end: N - 1 } : null, path: frames.map(() => ({ x: 0, y: 0 })), ms: now() - T0 });
  if (N < 3) return empty(false);

  // 1. consecutive-frame translation, cuts, chained path (per shot)
  const ps: PairShift[] = [{ dx: 0, dy: 0, blocks: 0, cut: 0, measurable: true }];
  for (let t = 1; t < N; t++) { cancel(); ps.push(pairShift(frames[t - 1], frames[t], ok[t - 1], ok[t], hv[t - 1], hv[t], w, h, o)); o.onProgress?.(0.4 * t / N); }
  const cutScores = ps.slice(1).map((p) => p.cut).filter(isFinite).sort((x, y) => x - y), base = cutScores.length ? cutScores[cutScores.length >> 1] : 0, cutLevel = Math.max(4, 4 * base);
  const cuts: number[] = []; for (let t = 1; t < N; t++) if (ps[t].cut > cutLevel || !isFinite(ps[t].cut)) cuts.push(t);
  const brk = new Set(cuts);
  const shot = new Int32Array(N); for (let t = 1; t < N; t++) shot[t] = shot[t - 1] + (brk.has(t) ? 1 : 0);
  const C: Array<[number, number]> = new Array(N); C[0] = [0, 0];
  let unmeasurable = 0;
  for (let t = 1; t < N; t++) {
    if (brk.has(t)) { C[t] = [0, 0]; continue; }
    if (!ps[t].measurable) unmeasurable++;
    C[t] = [C[t - 1][0] + ps[t].dx, C[t - 1][1] + ps[t].dy];
  }
  // what temporal reconstruction will really use: a chain of INTEGER full-resolution pair shifts (see temporal.ts estimateMotion). A fractional pan rounds
  // differently from the direct measurement, and the difference accumulates over the plate window: that is the drift.
  const CI: Array<[number, number]> = new Array(N); CI[0] = [0, 0];
  for (let t = 1; t < N; t++) CI[t] = brk.has(t) ? [0, 0] : [CI[t - 1][0] + Math.round(ps[t].dx * S), CI[t - 1][1] + Math.round(ps[t].dy * S)];
  const measuredPairs = N - 1 - cuts.length;

  // texture: is there anything to measure at all?
  let texBlocks = 0, allBlocks = 0;
  { const t = N >> 1, B = o.block; for (let by = 0; by + B <= h; by += B) for (let bx = 0; bx + B <= w; bx += B) { allBlocks++; const st = blockStats(frames[t], ok[t], w, bx, by, B, noiseSd); if (st.valid && st.sd >= o.flatSd) texBlocks++; } }
  const flat = texBlocks < o.minBlocks;
  // nothing measurable (flat or noise-dominated picture): there is no structure that could be misaligned; the reconstruction's own checks decide
  if (flat) return { ...empty(true), cuts, path: C.map((c) => ({ x: c[0] * S, y: c[1] * S })) };

  // 2. chained alignment vs direct block alignment for anchor pairs
  const pairs: PairResult[] = []; let worst: { spread: number; i: number; j: number; field: Array<{ x: number; y: number; ex: number; ey: number }> } | null = null;
  const lags = [...new Set(o.lags.map((l) => Math.min(l, N - 1)).filter((l) => l >= 1))];
  const B = o.block, A: number[] = []; for (let t = 0; t < N; t += o.anchorEvery) A.push(t);
  let done = 0; const total = A.length * lags.length;
  for (const i of A) for (const L of lags) {
    cancel(); done++; if (done % 8 === 0) o.onProgress?.(0.4 + 0.6 * done / total);
    const j = i + L; if (j >= N || shot[i] !== shot[j]) continue;
    // the chained pair translations (sub-pixel, unbiased on band-limited footage) centre the block search; a chain that has wandered further than the window shows up as saturation
    const ix = Math.round(C[j][0] - C[i][0]), iy = Math.round(C[j][1] - C[i][1]);
    const sx = ix, sy = iy;
    const field: Array<{ x: number; y: number; ex: number; ey: number }> = []; let sat = 0;
    const collect = (inFocus: boolean) => {
      field.length = 0; sat = 0;
      for (let by = 0; by + B <= h; by += B) for (let bx = 0; bx + B <= w; bx += B) {
        if (inFocus && o.focus && (bx + B < o.focus.x0 || bx > o.focus.x1 || by + B < o.focus.y0 || by > o.focus.y1)) continue;
        const st = blockStats(frames[j], ok[j], w, bx, by, B, noiseSd); if (!st.valid || st.sd < o.flatSd) continue;
        const m = matchBlock(frames[i], frames[j], ok[i], ok[j], w, h, bx, by, B, ix, iy, o.searchRes);
        if (!m) continue;
        if (m.saturated) { sat++; field.push({ x: bx + B / 2, y: by + B / 2, ex: (m.dx - sx), ey: (m.dy - sy) }); continue; }
        field.push({ x: bx + B / 2, y: by + B / 2, ex: m.dx - sx, ey: m.dy - sy });
      }
    };
    collect(true); if (field.length < o.minBlocks) collect(false);
    if (field.length < o.minBlocks) { pairs.push({ i, j, spread: 0, drift: 0, blocks: field.length, saturated: sat, ok: true }); continue; }
    const mx = median(field.map((f) => f.ex)), my = median(field.map((f) => f.ey));
    const dev = field.map((f) => Math.hypot(f.ex - mx, f.ey - my));
    // a block that hit the edge of the search window is at least that far off
    const sp = Math.max(pct(dev, 0.9), sat / field.length > 0.1 ? o.searchRes : 0) * S;
    // field entries are displacements relative to (sx, sy): the direct translation is (sx + mx, sy + my) analysis px, the integer chain predicts CI full-res px
    const dr = Math.hypot((sx + mx) * S - (CI[j][0] - CI[i][0]), (sy + my) * S - (CI[j][1] - CI[i][1]));
    const good = sp <= o.spreadMaxPx && dr <= o.driftMaxPx;
    pairs.push({ i, j, spread: sp, drift: dr, blocks: field.length, saturated: sat, ok: good });
    if (!worst || sp > worst.spread) worst = { spread: sp, i, j, field: field.map((f) => ({ ...f })) };
  }
  const bad = pairs.filter((p) => !p.ok);
  // frames in very short shots cannot be verified (no pair of frames far enough apart inside the shot). A few such frames are a legitimate short shot; many of them mean the "cuts" are really
  // fast zoom/rotation/parallax breaking the continuity of the picture, which must not pass as "nothing to check".
  const shotLen = new Map<number, number>(); for (let t = 0; t < N; t++) shotLen.set(shot[t], (shotLen.get(shot[t]) ?? 0) + 1);
  const unverified: number[] = []; for (let t = 0; t < N; t++) if ((shotLen.get(shot[t]) ?? 0) < o.minShot) unverified.push(t);
  const unverifiedShare = unverified.length / N;
  const spread = pairs.reduce((m, p) => Math.max(m, p.spread), 0), drift = pairs.reduce((m, p) => Math.max(m, p.drift), 0);

  // 3. verdict
  let cause: MotionCause = "ok", fit: Certificate["fit"] = null;
  const unmeasurableShare = measuredPairs > 0 ? unmeasurable / measuredPairs : 0;
  let panSpeed = 0;
  if (bad.length) {
    const score = (p: PairResult) => Math.max(p.spread / o.spreadMaxPx, p.drift / o.driftMaxPx);
    const wp = bad.reduce((m, p) => (score(p) > score(m) ? p : m), bad[0]);
    panSpeed = Math.hypot(C[wp.j][0] - C[wp.i][0], C[wp.j][1] - C[wp.i][1]) * S / Math.max(1, wp.j - wp.i);
    if (wp.spread <= o.spreadMaxPx) cause = "fractional_pan";        // the scene moves as one rigid shift, but not by a whole number of pixels per frame
    else {
      const sp = bad.reduce((m, p) => (p.spread > m.spread ? p : m), bad[0]);
      const wf = worst && worst.i === sp.i && worst.j === sp.j ? worst : null;
      cause = "parallax";
      if (wf) {
        const f = affine(wf.field), lag = sp.j - sp.i;
        fit = { ...f, lag };
        const explained = f.affineResidual * S <= 0.5 * sp.spread, zoomBig = Math.abs(f.zoomTotal) >= 0.004, rotBig = Math.abs(f.rotationRad) >= 0.004;
        if (explained && (zoomBig || rotBig)) cause = zoomBig && rotBig ? "zoom_rotation" : zoomBig ? "zoom" : "rotation";
      }
    }
  } else if (!flat && (unmeasurableShare > 0.3 || unverifiedShare > 0.3)) cause = "unmeasurable";

  // 4. longest range with no failing pair fully inside it (a suggestion only; the caller decides)
  let safeRange: Certificate["safeRange"] = null;
  { const lim = new Array<number>(N + 1).fill(N - 1);                  // lim[a] = last frame b such that [a,b] contains no failing pair
    const failBy = new Map<number, number>(); for (const p of bad) failBy.set(p.i, Math.min(failBy.get(p.i) ?? N, p.j - 1));
    for (const t of unverified) failBy.set(t, Math.min(failBy.get(t) ?? N, t - 1));
    let run = N - 1; for (let a = N - 1; a >= 0; a--) { run = Math.min(run, failBy.get(a) ?? N - 1); lim[a] = run; }
    let bestLen = 0, bs = 0; for (let a = 0; a < N; a++) { const len = lim[a] - a + 1; if (len > bestLen) { bestLen = len; bs = a; } }
    if (bestLen >= 15) safeRange = { start: bs, end: bs + bestLen - 1 };
  }
  const verdictOk = bad.length === 0 && cause !== "unmeasurable";
  if (!verdictOk && safeRange && o.verifyRange !== false) {
    // the suggestion is only offered when the range itself passes the same test
    let cand: { start: number; end: number } | null = safeRange;
    for (let it = 0; it < 14 && cand; it++) {
      cancel();
      const base: { start: number; end: number } = cand;
      const sub: Certificate = certifyMotion(frames.slice(base.start, base.end + 1), w, h, masks.slice(base.start, base.end + 1), { ...opts, verifyRange: false });
      if (sub.ok) break;
      // trim the side where the worst failing pair lies, by about a tenth of the range
      const failing = sub.pairs.filter((p) => !p.ok), wp = failing.length ? failing.reduce((m, p) => (Math.max(p.spread / o.spreadMaxPx, p.drift / o.driftMaxPx) > Math.max(m.spread / o.spreadMaxPx, m.drift / o.driftMaxPx) ? p : m)) : null;
      const len = base.end - base.start + 1, step = Math.max(2, Math.round(len * 0.1)), centre = (len - 1) / 2, atEnd = wp ? (wp.i + wp.j) / 2 >= centre : true;
      cand = atEnd ? { start: base.start, end: base.end - step } : { start: base.start + step, end: base.end };
      if (cand.end - cand.start + 1 < 15) cand = null;
    }
    safeRange = cand;
  }
  return { ok: verdictOk, cause: verdictOk ? "ok" : cause, spread, drift, worstPair: worst ? { i: worst.i, j: worst.j } : null, pairs, cuts, unmeasurablePairs: unmeasurable, flat, fit, panSpeed,
    safeRange: verdictOk ? { start: 0, end: N - 1 } : safeRange, path: C.map((c) => ({ x: c[0] * S, y: c[1] * S })), ms: now() - T0 };
}

/** least-squares affine fit of a displacement field e(p) = t + M (p - centroid): returns the relative scale change, the rotation (radians) and the remaining misfit (analysis px, P90) */
function affine(field: Array<{ x: number; y: number; ex: number; ey: number }>): MotionFit {
  const n = field.length; if (n < 4) return { zoomTotal: 0, rotationRad: 0, affineResidual: Infinity };
  const cx = field.reduce((s, f) => s + f.x, 0) / n, cy = field.reduce((s, f) => s + f.y, 0) / n;
  // solve [ex] = tx + a*(x-cx) + b*(y-cy) ; [ey] = ty + c*(x-cx) + d*(y-cy)   (two independent 3-parameter fits)
  const fit3 = (get: (f: (typeof field)[number]) => number) => {
    let sxx = 0, sxy = 0, syy = 0, sx = 0, sy = 0, se = 0, sxe = 0, sye = 0;
    for (const f of field) { const x = f.x - cx, y = f.y - cy, e = get(f); sxx += x * x; sxy += x * y; syy += y * y; sx += x; sy += y; se += e; sxe += x * e; sye += y * e; }
    // normal equations [[n,sx,sy],[sx,sxx,sxy],[sy,sxy,syy]] * [t,a,b] = [se,sxe,sye]
    const M = [[n, sx, sy, se], [sx, sxx, sxy, sxe], [sy, sxy, syy, sye]];
    for (let c = 0; c < 3; c++) { let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]]; const d = M[c][c] || 1e-12; for (let k = c; k < 4; k++) M[c][k] /= d; for (let r = 0; r < 3; r++) if (r !== c) { const f = M[r][c]; for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k]; } }
    return [M[0][3], M[1][3], M[2][3]];
  };
  const [tx, a, b] = fit3((f) => f.ex), [ty, c, d] = fit3((f) => f.ey);
  const res = field.map((f) => Math.hypot(f.ex - (tx + a * (f.x - cx) + b * (f.y - cy)), f.ey - (ty + c * (f.x - cx) + d * (f.y - cy))));
  return { zoomTotal: (a + d) / 2, rotationRad: (c - b) / 2, affineResidual: pct(res, 0.9) };
}
