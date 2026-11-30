/**
 * Test 3B, group 1, E4: how the 5 px clearance rule and the final safety net behave when the TRACKED position is only an ESTIMATE of the true position.
 * KIND OF EVIDENCE: SYNTHETIC (random rectangles and offsets near the 5 px boundary and in the corners; no video, no browser, no tracker). The REAL checkContainment / shiftMask / dilateMask /
 *   masksTouchInteriorEdge are called; the oracles below are plain arithmetic from the user's rule and do not call them.
 * PRE-REGISTERED PASS/FAIL (fixed before the first run):
 *   D  (mandatory, every error size δ)   the decision on the ESTIMATED position equals the rule "accept iff the room to every interior side is at least 5 px" computed here by arithmetic.
 *   P1 (mandatory, every δ)              an accepted case never has an estimated dilated cleaning mask touching an interior edge (the safety net cannot fire at the default clearance).
 *   P0 (mandatory, δ = 0)                with a perfect estimate an accepted case's TRUE dilated mask never touches an interior edge, and the decision is also correct against the true room.
 *   INFO (δ > 0, NO threshold)           accepted although the TRUE dilated mask touches an interior edge, and accepted although the TRUE room is under 5 px; the smallest δ at which each first appears.
 *                                        This is NOT a claim about the tracker: the approved decision is that no small error (0.1, 0.25 px) is ever promised as a bound. It sizes the error budget that the later
 *                                        tracker-error study (E3) will be compared with.
 *   npx tsx tests/containment-perturb.test.ts
 */
import { checkContainment, shiftMask, masksTouchInteriorEdge, type TrackResult, type RegionEdges } from "../src/lib/track/tracker";
import { dilateMask } from "../src/lib/inpaint/temporal";
let pass = 0, fail = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { if (ok) pass++; else { fail++; failures.push(name); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
let seed = 20261129; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }, ri = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1)), ru = (a: number, b: number) => a + rnd() * (b - a);
const W = 64, H = 48, MARGIN = 4, REQUIRED = MARGIN + 1;
const SIDES = ["left", "top", "right", "bottom"] as const; type Side = typeof SIDES[number];
const rect = (x0: number, y0: number, x1: number, y1: number) => { const m = new Uint8Array(W * H); for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1; return m; };
const result = (km: Uint8Array, dx: number, dy: number): TrackResult => ({ frames: [{ status: "tracked", anchor: 0, dx, dy, needsReview: false }], keyframes: [{ frame: 0, mask: km }], w: W, h: H, needsReview: [], warnings: [], candidates: [], camera: { checked: 0, moving: false, samples: [] }, counts: {} } as unknown as TrackResult);
// ORACLE (arithmetic only): room to each side of the bounding box at a given offset
const room = (b: number[], dx: number, dy: number): Record<Side, number> => ({ left: b[0] + dx, top: b[1] + dy, right: W - 1 - (b[2] + dx), bottom: H - 1 - (b[3] + dy) });
const ruleAccepts = (r: Record<Side, number>, edges: RegionEdges) => SIDES.every((k) => !edges[k] || r[k] >= REQUIRED);

const DELTAS = [0, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2], N = 120000;
type Row = { delta: number; accepted: number; dMismatch: number; p1: number; truthTouch: number; truthUnder5: number; worstShort: number };
const rows: Row[] = [];
for (const delta of DELTAS) {
  const row: Row = { delta, accepted: 0, dMismatch: 0, p1: 0, truthTouch: 0, truthUnder5: 0, worstShort: 0 }; let p0bad = 0;
  for (let i = 0; i < N; i++) {
    const w = ri(4, 20), h = ri(4, 14), x0 = ri(0, W - w - 1), y0 = ri(0, H - h - 1), x1 = x0 + w - 1, y1 = y0 + h - 1, b = [x0, y0, x1, y1], km = rect(x0, y0, x1, y1);
    // estimated offset: one chosen side (and sometimes a second one = a corner) is put at an estimated room of 3.5..7.5 px, the other axis stays well inside
    const s1 = SIDES[ri(0, 3)], r1 = ru(3.5, 7.5); let ex = 0, ey = 0;
    const setSide = (s: Side, r: number) => { if (s === "left") ex = r - x0; else if (s === "right") ex = W - 1 - x1 - r; else if (s === "top") ey = r - y0; else ey = H - 1 - y1 - r; };
    ex = ru(9 - x0, W - 1 - 9 - x1); ey = ru(9 - y0, H - 1 - 9 - y1); if (!isFinite(ex) || (W - 1 - 9 - x1) < (9 - x0)) ex = 0; if (!isFinite(ey) || (H - 1 - 9 - y1) < (9 - y0)) ey = 0;
    setSide(s1, r1);
    if (rnd() < 0.3) { const s2 = SIDES.filter((s) => (s === "left" || s === "right") !== (s1 === "left" || s1 === "right"))[ri(0, 1)]; setSide(s2, ru(3.5, 7.5)); }
    const edges: RegionEdges = rnd() < 0.7 ? { left: true, top: true, right: true, bottom: true } : { left: rnd() < 0.7, top: rnd() < 0.7, right: rnd() < 0.7, bottom: rnd() < 0.7 };
    // true offset = estimate + error: uniform in [-δ, δ]^2, or (half of the time) pushed by δ toward the chosen side, the worst case for acceptance
    let tx = ex, ty = ey;
    if (rnd() < 0.5) { tx += ru(-delta, delta); ty += ru(-delta, delta); }
    else { if (s1 === "left") tx -= delta; else if (s1 === "right") tx += delta; else if (s1 === "top") ty -= delta; else ty += delta; }
    const cont = checkContainment(result(km, ex, ey), edges, REQUIRED);
    const estRoom = room(b, ex, ey), trueRoom = room(b, tx, ty);
    if (cont.ok !== ruleAccepts(estRoom, edges)) row.dMismatch++;                               // D
    if (!cont.ok) continue;
    row.accepted++;
    const estMask = dilateMask(shiftMask(km, W, H, ex, ey), W, H, MARGIN);
    if (masksTouchInteriorEdge([estMask], W, H, edges).length > 0) row.p1++;                    // P1
    const trueMask = dilateMask(shiftMask(km, W, H, tx, ty), W, H, MARGIN);
    const touch = masksTouchInteriorEdge([trueMask], W, H, edges).length > 0;
    if (touch) row.truthTouch++;                                                                // INFO
    const short = Math.max(0, ...SIDES.filter((k) => edges[k]).map((k) => REQUIRED - trueRoom[k]));
    if (short > 1e-9) { row.truthUnder5++; row.worstShort = Math.max(row.worstShort, short); }
    if (delta === 0 && (touch || short > 1e-9)) p0bad++;                                        // P0
  }
  rows.push(row);
  check(`δ=${delta}: [D] the decision on the estimated position equals the arithmetic rule in all ${N} trials (${row.accepted} accepted)`, row.dMismatch === 0, `mismatches ${row.dMismatch}`);
  check(`δ=${delta}: [P1] no accepted case has an estimated dilated mask touching an interior edge`, row.accepted > 5000 && row.p1 === 0, `touching ${row.p1} of ${row.accepted}`);
  if (delta === 0) check("δ=0: [P0] a perfect estimate: accepted ⇒ the TRUE dilated mask is clear AND the true room is ≥ 5 on every interior side", p0bad === 0, `violations ${p0bad}`);
}
console.log("\nINFO (no threshold; SYNTHETIC; how far an estimate may be off before the 5 px rule can accept a case whose TRUE position is too close):");
console.log("  δ (px)  accepted  accepted-but-true-mask-touches-edge  accepted-but-true-room<5   worst true shortfall (px)");
for (const r of rows) console.log(`  ${String(r.delta).padEnd(6)}  ${String(r.accepted).padEnd(8)}  ${(r.truthTouch + " (" + ((100 * r.truthTouch) / r.accepted).toFixed(2) + "%)").padEnd(34)}  ${(r.truthUnder5 + " (" + ((100 * r.truthUnder5) / r.accepted).toFixed(2) + "%)").padEnd(24)}  ${r.worstShort.toFixed(3)}`);
const firstTouch = rows.find((r) => r.truthTouch > 0)?.delta, firstUnder = rows.find((r) => r.truthUnder5 > 0)?.delta;
console.log(`  smallest δ at which an accepted case has a touching TRUE dilated mask: ${firstTouch ?? "none in this grid"}; smallest δ with a TRUE room under 5 px: ${firstUnder ?? "none in this grid"}`);
console.log("  (any δ > 0 can make the TRUE room fall under 5 px, by construction: the rule is decided on the estimate. The product therefore never calls an estimated number exact, and the extra 1 px of CLEARANCE_EXTRA is the only absorption of tracker error.)");
console.log(`\n${pass}/${pass + fail} passed${fail ? "  FAILED: " + failures.join("; ") : ""}`); process.exit(fail ? 1 : 0);
