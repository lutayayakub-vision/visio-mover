/**
 * Stage 2 / Test-3A remaining fix 1: the final safety net (the dilated cleaning mask touching an inner border although checkContainment passed).
 * SYNTHETIC property test (random rectangles and offsets, no video): at the DEFAULT clearance (margin + 1) the net must be unreachable by construction;
 * at clearance = margin (debug.clearanceExtra 0) it must be reachable, which is what the end-to-end browser test relies on.
 *   npx tsx tests/safety-net.test.ts
 */
import { checkContainment, shiftMask, masksTouchInteriorEdge, interiorSidesTouched, type TrackResult, type RegionEdges } from "../src/lib/track/tracker";
import { dilateMask } from "../src/lib/inpaint/temporal";
let pass = 0, fail = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { if (ok) pass++; else { fail++; failures.push(name); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
let seed = 20261128; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }, ri = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const W = 64, H = 48, MARGIN = 4;
const rect = (x0: number, y0: number, x1: number, y1: number) => { const m = new Uint8Array(W * H); for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1; return m; };
const result = (km: Uint8Array, dx: number, dy: number): TrackResult => ({ frames: [{ status: "tracked", anchor: 0, dx, dy, needsReview: false }], keyframes: [{ frame: 0, mask: km }], w: W, h: H, needsReview: [], warnings: [], candidates: [], camera: { checked: 0, moving: false, samples: [] }, counts: {} } as unknown as TrackResult);
function trial(clearance: number) {
  const x0 = ri(0, W - 8), y0 = ri(0, H - 8), x1 = ri(x0, Math.min(W - 1, x0 + 20)), y1 = ri(y0, Math.min(H - 1, y0 + 14));
  const km = rect(x0, y0, x1, y1), dx = (rnd() - 0.5) * 70, dy = (rnd() - 0.5) * 50;
  const edges: RegionEdges = { left: rnd() < 0.7, top: rnd() < 0.7, right: rnd() < 0.7, bottom: rnd() < 0.7 };
  const cont = checkContainment(result(km, dx, dy), edges, clearance);
  if (!cont.ok) return null;                                   // refused by the containment check: the net is never reached
  const mask = dilateMask(shiftMask(km, W, H, dx, dy), W, H, MARGIN);
  return { net: masksTouchInteriorEdge([mask], W, H, edges).length > 0, mask, edges };
}
let accepted = 0, netHits = 0;
for (let i = 0; i < 200000; i++) { const t = trial(MARGIN + 1); if (!t) continue; accepted++; if (t.net) netHits++; }
check(`default clearance ${MARGIN + 1}: ${accepted} accepted random cases, the safety net fired in ${netHits} of them`, accepted > 20000 && netHits === 0);
let acc0 = 0, hits0 = 0, sample: ReturnType<typeof trial> = null;
for (let i = 0; i < 200000; i++) { const t = trial(MARGIN); if (!t) continue; acc0++; if (t.net) { hits0++; sample ??= t; } }
check(`clearance ${MARGIN} (= margin, i.e. debug.clearanceExtra 0): the net IS reachable (${hits0} of ${acc0} accepted cases)`, hits0 > 100);
const s = sample!;
const sides = interiorSidesTouched([s.mask], W, H, s.edges);
check("interiorSidesTouched reports only sides that are interior edges and really touched", sides.length > 0 && sides.every((k) => s.edges[k]), JSON.stringify(sides));
check("interiorSidesTouched: a mask touching nothing reports no side", interiorSidesTouched([rect(20, 20, 30, 30)], W, H, { left: true, top: true, right: true, bottom: true }).length === 0);
console.log(`\n${pass}/${pass + fail} passed${fail ? "  FAILED: " + failures.join("; ") : ""}`); process.exit(fail ? 1 : 0);
