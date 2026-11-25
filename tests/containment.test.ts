/**
 * Stage 2 / M4 fix 1: the whole object must fit inside the working area (src/lib/track/tracker.ts checkContainment, masksTouchInteriorEdge).
 *   npx tsx tests/containment.test.ts
 */
import { checkContainment, masksTouchInteriorEdge, type TrackResult, type TrackFrame, type RegionEdges } from "../src/lib/track/tracker";
let pass = 0, fail = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { if (ok) pass++; else { fail++; failures.push(name); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
const W = 100, H = 80, ALL: RegionEdges = { left: true, top: true, right: true, bottom: true }, NONE: RegionEdges = { left: false, top: false, right: false, bottom: false };
const rect = (x0: number, y0: number, x1: number, y1: number) => { const m = new Uint8Array(W * H); for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1; return m; };
const fr = (status: TrackFrame["status"], dx = 0, dy = 0, anchor = 0): TrackFrame => ({ status, anchor, dx, dy, needsReview: false });
const res = (frames: TrackFrame[], km = rect(40, 30, 59, 49)): TrackResult => ({ frames, keyframes: [{ frame: 0, mask: km }], w: W, h: H, needsReview: [], warnings: [], candidates: [], camera: { checked: 0, moving: false, samples: [] }, counts: {} as never, stats: { ms: { gray: 0, track: 0, merge: 0, camera: 0, total: 0 }, matches: 0 } });
const C = 5;

// 1. fully inside
let r = checkContainment(res([fr("keyframe"), fr("tracked", 10, 5), fr("tracked", -30, -20)]), ALL, C);
check("object fully inside with clearance: ok, 3 frames checked", r.ok && r.checked === 3 && r.violations.length === 0);
// 2. each side, exact boundary
const left = (dx: number) => checkContainment(res([fr("tracked", dx, 0)]), ALL, C);
check("left: object left edge exactly `clearance` from the border is accepted (x0=5)", left(-35).ok);
check("left: one pixel closer is refused and reports 1 px", (() => { const q = left(-36); return !q.ok && q.worst.left === 1 && q.worst.top + q.worst.right + q.worst.bottom === 0; })());
const right = (dx: number) => checkContainment(res([fr("tracked", dx, 0)]), ALL, C);
check("right: x1=59+dx must be ≤ 99-5=94 → dx=35 ok, dx=36 refused by 1", right(35).ok && right(36).worst.right === 1);
const top = (dy: number) => checkContainment(res([fr("tracked", 0, dy)]), ALL, C);
check("top: y0=30+dy ≥ 5 → dy=-25 ok, dy=-26 refused by 1", top(-25).ok && top(-26).worst.top === 1);
const bottom = (dy: number) => checkContainment(res([fr("tracked", 0, dy)]), ALL, C);
check("bottom: y1=49+dy ≤ 79-5=74 → dy=25 ok, dy=26 refused by 1", bottom(25).ok && bottom(26).worst.bottom === 1);
// 3. crossing by a lot, corners
r = checkContainment(res([fr("tracked", -60, -45)]), ALL, C);
check("corner crossing: reports both sides with the real overshoot (left 25, top 20)", !r.ok && r.worst.left === 25 && r.worst.top === 20, JSON.stringify(r.worst));
// 4. exempt sides
r = checkContainment(res([fr("tracked", -60, 0)]), { ...ALL, left: false }, C);
check("a side on the video border is exempt (object may be cut by the video itself)", r.ok);
r = checkContainment(res([fr("tracked", -60, -45)]), { ...ALL, left: false }, C);
check("exempt left but top still refused", !r.ok && r.worst.left === 0 && r.worst.top === 20);
check("no interior side at all: nothing can be refused", checkContainment(res([fr("tracked", -90, -70)]), NONE, C).ok);
// 5. status handling
r = checkContainment(res([fr("absent", -90, 0), fr("lost", -90, 0), fr("uncertain", -90, 0), fr("tracked", 0, 0)]), ALL, C);
check("absent / lost / uncertain frames are skipped (other checks own them); tracked frame counted", r.ok && r.checked === 1);
r = checkContainment(res([fr("tracked", 0, 0), fr("reentry", -60, 0), fr("interpolated", -60, 0)]), ALL, C);
check("re-entry and interpolated frames ARE checked", !r.ok && r.violations.map((v) => v.frame).join() === "1,2");
// 6. leaving and re-entering: violations are listed per frame, in order
r = checkContainment(res([fr("keyframe"), fr("tracked", 0, -26), fr("tracked", 0, -40), fr("absent"), fr("reentry", 0, -40), fr("tracked", 0, 0)]), ALL, C);
check("leave / re-enter: exactly the crossing frames listed (1,2,4) with worst 15", !r.ok && r.violations.map((v) => v.frame).join() === "1,2,4" && r.worst.top === 15, JSON.stringify(r.violations.map((v) => v.frame)));
// 7. sub-pixel offsets round up (conservative)
check("sub-pixel offset: -25.4 → 4.6 px room < 5 → refused by 1", !top(-25.4).ok && top(-25.4).worst.top === 1);
// 8. second keyframe / anchor
{ const rr = res([fr("keyframe"), fr("tracked", 0, 0, 1)]); rr.keyframes.push({ frame: 1, mask: rect(2, 30, 20, 49) }); const q = checkContainment(rr, ALL, C); check("anchor keyframe's own mask is used per frame (second keyframe too close to the left border)", !q.ok && q.violations[0].frame === 1 && q.worst.left === 3); }
// 9. empty mask
{ const rr = res([fr("tracked")], new Uint8Array(W * H)); check("empty keyframe mask: nothing to check, no crash", checkContainment(rr, ALL, C).ok); }
// 10. final-mask safety net
{ const a = rect(0, 10, 20, 20), b = rect(10, 10, 20, 20), c = rect(10, 0, 20, 5), d = rect(10, 70, 20, 79), e2 = rect(80, 10, 99, 20);
  check("safety net: masks touching an interior border are found (left, top, bottom, right)", masksTouchInteriorEdge([a, b, c, d, e2], W, H, ALL).join() === "0,2,3,4");
  check("safety net: exempt sides are ignored", masksTouchInteriorEdge([a, e2], W, H, { ...ALL, left: false, right: false }).length === 0); }
console.log(`\n${pass}/${pass + fail} passed${fail ? "  FAILED: " + failures.join("; ") : ""}`);
process.exit(fail ? 1 : 0);
