/**
 * Stage 2 / corrective phase, Fix 4: the 5 px clearance BOUNDARY on all four sides, with fractional (tracked) positions and exact keyframes.
 * KIND OF EVIDENCE: SYNTHETIC UNIT. Positions are constructed by hand and fed to checkContainment; no video, no tracker, no browser.
 * ORACLE: written from the user's rule only ("the object must keep at least 5 px of room to an interior border"): refuse iff room < 5, and the conservative size is ceil(5 - room).
 *         It uses no function of the implementation. SHARED ASSUMPTION: the required room (5 = mask margin 4 + 1 safety pixel) is a constant of the product, restated here, not derived.
 * Why this exists: integer-pixel video fixtures cannot tell a decision tolerance of 0.5 px from none (a 0.5 px tolerance changes ceil() only for fractional positions); this test can.
 *   npx tsx tests/clearance-boundary.test.ts
 */
import { checkContainment, type TrackResult, type TrackFrame, type RegionEdges } from "../src/lib/track/tracker";
let pass = 0, fail = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { if (ok) pass++; else { fail++; failures.push(name); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
const W = 200, H = 160, REQUIRED = 5, ALL: RegionEdges = { left: true, top: true, right: true, bottom: true };
const SIDES = ["left", "top", "right", "bottom"] as const; type Side = typeof SIDES[number];
// object bbox x 80..99, y 60..79 (20x20), fully inside; room on each side is then moved by a (fractional) offset
const BX0 = 80, BY0 = 60, BX1 = 99, BY1 = 79;
const rect = () => { const m = new Uint8Array(W * H); for (let y = BY0; y <= BY1; y++) for (let x = BX0; x <= BX1; x++) m[y * W + x] = 1; return m; };
const mk = (f: TrackFrame): TrackResult => ({ frames: [f], keyframes: [{ frame: 0, mask: rect() }], w: W, h: H, needsReview: [], warnings: [], candidates: [], camera: { checked: 0, moving: false } } as unknown as TrackResult);
const tracked = (dx: number, dy: number): TrackFrame => ({ status: "tracked", anchor: 0, dx, dy, needsReview: false });
// offset that leaves exactly `room` px between the object and `side`
const place = (side: Side, room: number): { dx: number; dy: number } => side === "left" ? { dx: room - BX0, dy: 0 } : side === "top" ? { dx: 0, dy: room - BY0 }
  : side === "right" ? { dx: (W - 1 - room) - BX1, dy: 0 } : { dx: 0, dy: (H - 1 - room) - BY1 };

console.log("1. [UNIT, arithmetic oracle] a tracked (fractional) position: refused iff room < 5, on every side; the conservative size is ceil(5 - room); no pixel count is shown");
const ROOMS = [5.5, 5.0001, 5, 4.9999, 4.99, 4.9, 4.75, 4.51, 4.5, 4.49, 4.26, 4.01, 4, 3.5, 0];
for (const side of SIDES) {
  const bad: string[] = [];
  for (const room of ROOMS) {
    const { dx, dy } = place(side, room), r = checkContainment(mk(tracked(dx, dy)), ALL, REQUIRED);
    const expectRefused = room < REQUIRED, expectWorst = expectRefused ? Math.ceil(REQUIRED - room) : 0;
    if (r.ok === expectRefused) bad.push(`room ${room}: ok=${r.ok}`);
    else if (SIDES.some((k) => r.worst[k] !== (k === side ? expectWorst : 0))) bad.push(`room ${room}: worst ${JSON.stringify(r.worst)} ≠ ${expectWorst} on ${side}`);
    else if (SIDES.some((k) => r.needs[k] !== 0)) bad.push(`room ${room}: a tracked position showed a number ${JSON.stringify(r.needs)}`);
  }
  check(`${side}: ${ROOMS.length} rooms from 5.5 down to 0 (incl. 5.0001, 5, 4.9999, 4.9, 4.5, 4.49): decision, conservative size and 'no number' all as the rule says`, bad.length === 0, bad.slice(0, 3).join("; "));
}

console.log("2. [UNIT] exactly 5 px is ACCEPTED and just under 5 px is REFUSED, on every side and in every corner (both sides at once)");
for (const side of SIDES) {
  const at5 = checkContainment(mk(tracked(place(side, 5).dx, place(side, 5).dy)), ALL, REQUIRED), under = checkContainment(mk(tracked(place(side, 4.999).dx, place(side, 4.999).dy)), ALL, REQUIRED);
  check(`${side}: room exactly 5 accepted; room 4.999 refused (worst 1, not exact, marginal)`, at5.ok && !under.ok && under.worst[side] === 1 && !under.exact && under.marginal);
}
for (const [a, b] of [["left", "top"], ["right", "top"], ["left", "bottom"], ["right", "bottom"]] as [Side, Side][]) {
  const pa = place(a, 5), pb = place(b, 5), at5 = checkContainment(mk(tracked(pa.dx + pb.dx, pa.dy + pb.dy)), ALL, REQUIRED);
  const qa = place(a, 5), qb = place(b, 4.5), one = checkContainment(mk(tracked(qa.dx + qb.dx, qa.dy + qb.dy)), ALL, REQUIRED);
  check(`corner ${a}+${b}: exactly 5 on both sides accepted; 4.5 on ${b} refused naming only ${b}`, at5.ok && !one.ok && one.worst[b] === 1 && one.worst[a] === 0);
}

console.log("3. [UNIT] a user keyframe is exact: the displayed number equals ceil(5 - room) at integer room and nothing is shown for the accepted case");
for (const side of SIDES) {
  const bad: string[] = [];
  for (const room of [6, 5, 4, 3, 1, 0]) {
    const { dx, dy } = place(side, room), f: TrackFrame = { status: "keyframe", anchor: 0, dx: 0, dy: 0, needsReview: false };
    // a keyframe is the user's own mask at offset 0, so move the MASK itself, not the offset
    const mask = new Uint8Array(W * H), ox = Math.round(dx), oy = Math.round(dy);
    for (let y = BY0; y <= BY1; y++) for (let x = BX0; x <= BX1; x++) mask[(y + oy) * W + (x + ox)] = 1;
    const r = checkContainment({ ...mk(f), keyframes: [{ frame: 0, mask }] } as TrackResult, ALL, REQUIRED), need = Math.max(0, REQUIRED - room);
    if (r.ok !== (need === 0)) bad.push(`room ${room}: ok=${r.ok}`); else if (need > 0 && (!r.exact || r.needs[side] !== need || r.worst[side] !== need || r.marginal)) bad.push(`room ${room}: ${JSON.stringify({ exact: r.exact, needs: r.needs, worst: r.worst })}`);
  }
  check(`${side}: keyframe at room 6,5 accepted; at 4,3,1,0 refused with the exact number 1,2,4,5 and exact=true`, bad.length === 0, bad.slice(0, 2).join("; "));
}

console.log(`\n${pass}/${pass + fail} passed${fail ? "  FAILED: " + failures.join("; ") : ""}`);
process.exit(fail ? 1 : 0);
