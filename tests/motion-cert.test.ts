/**
 * Stage 2 / M4 fix 2: motion certificate unit tests on synthetic grey scenes (src/lib/inpaint/motionCert.ts).
 * The labelled sweep on real encoded clips is tests/motion-sweep.ts; this file pins the logic.
 *   npx tsx tests/motion-cert.test.ts
 */
import { certifyMotion, estimateNoise, LIMITS } from "../src/lib/inpaint/motionCert";
let pass = 0, fail = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { if (ok) pass++; else { fail++; failures.push(name); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };

const W = 160, H = 90, N = 60;
// smooth band-limited texture (sum of sines) so that sub-pixel shifts are exact by construction
const tex = (x: number, y: number) => 128 + 40 * Math.sin(x * 0.21 + y * 0.13) + 30 * Math.sin(x * 0.09 - y * 0.27 + 1) + 25 * Math.sin(x * 0.4 + y * 0.35 + 2) + 18 * Math.sin(x * 0.15 + y * 0.5 + 3);
const mk = (f: (t: number, x: number, y: number) => number, n = N): Uint8Array[] => Array.from({ length: n }, (_, t) => { const g = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = Math.max(0, Math.min(255, Math.round(f(t, x, y)))); return g; });
const NOMASK = Array.from({ length: N }, () => null);
const cert = (fr: Uint8Array[]) => certifyMotion(fr, W, H, fr.map(() => null), { scale: 2 });

// 1. integer pans, any direction, are certified
for (const [vx, vy] of [[0, 0], [1, 0], [0, 1], [2, 0], [-2, 1], [1, 1]]) {
  const c = cert(mk((t, x, y) => tex(x + vx * t, y + vy * t)));
  check(`integer pan (${vx},${vy}) px/frame: certified`, c.ok && c.cause === "ok", `spread ${c.spread.toFixed(2)} drift ${c.drift.toFixed(2)}`);
}
// 2. a fractional pan accumulates integer rounding drift in the reconstruction chain: refused with the right cause
{ const c = cert(mk((t, x, y) => tex(x + 0.25 * t, y + 0.25 * t)));
  check("fractional pan 0.5 full-res px/frame at 45°: refused as fractional_pan, speed reported", !c.ok && c.cause === "fractional_pan" && c.panSpeed > 0.5, `${c.cause} drift ${c.drift.toFixed(2)} speed ${c.panSpeed.toFixed(2)}`); }
// 3. zoom, rotation, parallax
{ const z = cert(mk((t, x, y) => tex(80 + (x - 80) * (1 + 0.001 * t), 45 + (y - 45) * (1 + 0.001 * t))));
  check("mild zoom (6% over the clip): refused, classified as zoom", !z.ok && (z.cause === "zoom" || z.cause === "zoom_rotation"), `${z.cause} spread ${z.spread.toFixed(2)}`); }
{ const a = 0.0006, r = cert(mk((t, x, y) => { const dx = x - 80, dy = y - 45, c = Math.cos(a * t), s = Math.sin(a * t); return tex(80 + c * dx - s * dy, 45 + s * dx + c * dy); }));
  check("rotation (2° over the clip): refused, classified as rotation", !r.ok && (r.cause === "rotation" || r.cause === "zoom_rotation"), `${r.cause} spread ${r.spread.toFixed(2)}`); }
{ const p = cert(mk((t, x, y) => (y < 45 ? tex(x + 2 * t, y) : tex(x + 5 * t, y + 40))));
  check("parallax (two depth layers): refused (not a plain pan)", !p.ok && p.cause !== "fractional_pan", `${p.cause} spread ${p.spread.toFixed(2)}`); }
// 4. object masks: the certificate ignores the masked object (a moving disc must not look like parallax)
{ const fr = mk((t, x, y) => { const cx = 20 + 2 * t, cy = 45, d = Math.hypot(x - cx, y - cy); return d < 14 ? 255 - 3 * d : tex(x, y); });
  const masks = fr.map((_, t) => { const m = new Uint8Array(W * H), cx = 20 + 2 * t; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (Math.hypot(x - cx, y - 45) < 18) m[y * W + x] = 1; return m; });
  const withMask = certifyMotion(fr, W, H, masks, { scale: 2 }), without = certifyMotion(fr, W, H, NOMASK, { scale: 2 });
  check("masked moving object on a fixed camera: certified when masked", withMask.ok, `spread ${withMask.spread.toFixed(2)}`);
  check("(control) the same unmasked object is a motion outlier, so the mask matters", without.spread > withMask.spread, `${without.spread.toFixed(2)} > ${withMask.spread.toFixed(2)}`); }
// 5. noise
{ let seed = 12345; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const noisy = mk((t, x, y) => 110 + 9 * gauss());
  const ok1 = new Uint8Array(W * H).fill(1);
  check("noise estimate of pure Gaussian noise (σ=9) is close", Math.abs(estimateNoise(noisy[0], ok1, W, H) - 9) < 1.5, `σ≈${estimateNoise(noisy[0], ok1, W, H).toFixed(2)}`);
  const c = cert(noisy);
  check("pure sensor noise (nothing to align): certificate does not invent a motion problem", c.ok && c.flat, `${c.cause} flat=${c.flat}`);
  const tn = mk((t, x, y) => tex(x + 2 * t, y) + 6 * gauss());
  const c2 = cert(tn);
  check("noisy (σ=6) integer pan: still certified", c2.ok, `spread ${c2.spread.toFixed(2)} drift ${c2.drift.toFixed(2)}`);
  const c3 = cert(mk((t, x, y) => tex(x + 0.25 * t, y + 0.25 * t) + 6 * gauss()));
  check("noisy fractional pan: still refused", !c3.ok, `${c3.cause}`); }
// 6. cuts: two different shots are compared only within themselves
{ const fr = mk((t, x, y) => (t < 30 ? tex(x + 2 * t, y) : 255 - tex((x + 3 * t) * 1.3 + 50, y + 20)));
  const c = cert(fr);
  check("hard cut between two steady shots: cut found, both shots certified", c.cuts.length === 1 && c.cuts[0] === 30 && c.ok, `cuts ${c.cuts} ok ${c.ok} ${c.cause}`); }
// 7. safe sub-range
{ // first 40 frames steady, then a zoom
  const fr = mk((t, x, y) => (t < 40 ? tex(x + t, y) : tex(80 + (x + 40 - 80) * (1 + 0.004 * (t - 40)), 45 + (y - 45) * (1 + 0.004 * (t - 40)))));
  const c = cert(fr);
  check("steady 40 frames then a zoom: refused", !c.ok);
  check("safe range suggested: starts at 0, ends before the zoom, never longer than the clip", !!c.safeRange && c.safeRange.start === 0 && c.safeRange.end >= 25 && c.safeRange.end <= 45, JSON.stringify(c.safeRange));
  const bad = cert(mk((t, x, y) => tex(80 + (x - 80) * (1 + 0.004 * t), 45 + (y - 45) * (1 + 0.004 * t))));
  check("zoom throughout: no safe range", !bad.ok && bad.safeRange === null, JSON.stringify(bad.safeRange)); }
// 7b. fast zoom that the cut detector takes for cuts must not slip through as "nothing to check"
{ const c = cert(mk((t, x, y) => tex(80 + (x - 80) * (1 + 0.03 * t), 45 + (y - 45) * (1 + 0.03 * t))));
  check("very fast zoom (picture changes like a cut every frame): refused, never certified", !c.ok, `${c.cause} cuts ${c.cuts.length}`); }
// 8. cancellation + tiny input
{ let n = 0; let threw = false; try { certifyMotion(mk((t, x, y) => tex(x + t, y)), W, H, NOMASK, { scale: 2, shouldCancel: () => ++n > 3 }); } catch (e) { threw = (e as Error).name === "CertCancelled"; }
  check("cancellation is honoured promptly", threw);
  const tiny = certifyMotion(mk((t, x, y) => tex(x, y), 2), W, H, [null, null], { scale: 2 });
  check("fewer than 3 frames: nothing to certify, ok", tiny.ok); }
check("limits are the calibrated ones", LIMITS.spreadMaxPx === 1 && LIMITS.driftMaxPx === 2);
console.log(`\n${pass}/${pass + fail} passed${fail ? "  FAILED: " + failures.join("; ") : ""}`);
process.exit(fail ? 1 : 0);
