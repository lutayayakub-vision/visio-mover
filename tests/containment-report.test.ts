/**
 * Stage 2 / M4 Test-3A fix 3: exact (keyframe) versus estimated (tracked) clearance, and honest shortfall reporting.
 * The accept/refuse decision and the conservative integer `worst` must be EXACTLY what they were; only extra reporting fields are new.
 *   npx tsx tests/containment-report.test.ts
 */
import { checkContainment, TRACK_NOISE_PX, type TrackResult, type TrackFrame, type RegionEdges, type SideAmounts } from "../src/lib/track/tracker";
let pass = 0, fail = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { if (ok) pass++; else { fail++; failures.push(name); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
const W = 100, H = 80, ALL: RegionEdges = { left: true, top: true, right: true, bottom: true };
const rect = (x0: number, y0: number, x1: number, y1: number) => { const m = new Uint8Array(W * H); for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1; return m; };
const fr = (status: TrackFrame["status"], dx = 0, dy = 0, anchor = 0): TrackFrame => ({ status, anchor, dx, dy, needsReview: false });
const KM = rect(40, 30, 59, 49);   // bbox x 40..59, y 30..49
const res = (frames: TrackFrame[], km = KM): TrackResult => ({ frames, keyframes: [{ frame: 0, mask: km }], w: W, h: H, needsReview: [], warnings: [], candidates: [], camera: { checked: 0, moving: false, samples: [] }, counts: {} as never, stats: {} as never } as unknown as TrackResult);
const C = 5;
// room on the right side = (W-1-C) - (59+dx) ... use the LEFT side: room = 40+dx ; required 5. dx = -35 gives room 5.
const leftRoom = (room: number) => room - 40;   // dx that leaves exactly `room` px between the object and the left border

console.log("1. keyframes are exact");
{ const ok5 = checkContainment(res([fr("keyframe")], rect(5, 30, 24, 49)), ALL, C);
  check("keyframe object at exactly 5 px of room: accepted", ok5.ok && ok5.exact && !ok5.marginal);
  const k4 = checkContainment(res([fr("keyframe")], rect(4, 30, 24, 49)), ALL, C);
  check("keyframe at 4 px of room: refused, exact, needs exactly 1 (not an estimate), worst 1, not marginal", !k4.ok && k4.exact && !k4.marginal && k4.needs.left === 1 && k4.worst.left === 1 && k4.violations[0].exact === true, JSON.stringify(k4.needs));
  const k0 = checkContainment(res([fr("keyframe")], rect(0, 30, 24, 49)), ALL, C);
  check("keyframe touching the border (room 0): needs exactly 5, exact", !k0.ok && k0.exact && k0.needs.left === 5 && k0.worst.left === 5); }

console.log("2. tracked frames are estimates; a shortfall within the tracker's noise is 'marginal', never '1 more pixel'");
{ const at = (room: number) => checkContainment(res([fr("tracked", leftRoom(room), 0)]), ALL, C);
  const exact5 = at(5), a504 = at(5.04), a496 = at(4.96), a491 = at(4.91);
  check("tracked room exactly 5 (float 5.0): accepted, as before", exact5.ok);
  check("tracked room 5.04: accepted, as before (no tolerance added, none removed)", a504.ok);
  check("tracked room 4.96 (0.04 short): still REFUSED (the 5 px rule is not weakened) ...", !a496.ok && a496.worst.left === 1);
  check("... but reported as marginal, estimated, needing 0 confirmed px (it must not claim 1 more pixel)", a496.marginal && !a496.exact && a496.needs.left === 0 && a496.violations[0].exact === false && Math.abs(a496.violations[0].short.left - 0.04) < 1e-9, JSON.stringify({ needs: a496.needs, short: a496.violations[0].short.left }));
  check(`tracked room 4.91 (0.09 short, inside the tracker noise of ${TRACK_NOISE_PX} px): marginal`, a491.marginal && a491.needs.left === 0);
  const a47 = at(4.7), a40 = at(4.0), a39 = at(3.92), a30 = at(3.0), a25 = at(2.5);
  check("tracked room 4.7 (0.3 short): refused, no longer marginal, about 1 px", !a47.ok && !a47.marginal && a47.needs.left === 1 && a47.worst.left === 1);
  check("tracked room 4.0 (1.0 short): needs 1, worst 1 (one pixel short, not 2)", a40.needs.left === 1 && a40.worst.left === 1);
  check("tracked room 3.92 (1.08 short, within noise of 1): needs 1 although worst (conservative, rounded up) is 2", a39.needs.left === 1 && a39.worst.left === 2, `needs ${a39.needs.left} worst ${a39.worst.left}`);
  check("tracked room 3.0 (2 short): needs 2, worst 2", a30.needs.left === 2 && a30.worst.left === 2);
  check("tracked room 2.5 (2.5 short): needs 3 (rounded up, never under-stated), worst 3", a25.needs.left === 3 && a25.worst.left === 3); }

console.log("3. other statuses and mixes");
{ const st = (s: TrackFrame["status"]) => checkContainment(res([fr(s, leftRoom(4.96), 0)]), ALL, C);
  check("interpolated and reentry frames are estimates too (marginal, not exact)", st("interpolated").marginal && st("reentry").marginal && !st("interpolated").exact && !st("reentry").exact);
  check("lost, absent and uncertain frames are skipped exactly as before", checkContainment(res([fr("lost", -60), fr("absent", -60), fr("uncertain", -60)]), ALL, C).ok);
  const mix = checkContainment(res([fr("tracked", leftRoom(4.96), 0), fr("tracked", leftRoom(2), 0)]), ALL, C);
  check("a marginal frame together with a clear one: not marginal as a whole; needs is the larger", !mix.marginal && mix.needs.left === 3 && !mix.exact, JSON.stringify(mix.needs));
  const mk = checkContainment(res([fr("keyframe", 0, 0, 0), fr("tracked", leftRoom(4.96), 0)], rect(4, 30, 24, 49)), ALL, C);   // the keyframe (room 4) is exactly 1 px short; the tracked frame is far outside
  check("keyframe violation + tracked violation: not all exact, not marginal (the keyframe's 1 px is certain)", !mk.exact && !mk.marginal && mk.needs.left >= 1);
  const corner = checkContainment(res([fr("tracked", leftRoom(4.96), 4.97 - 30)]), ALL, C);   // left 0.04 short, top: y0=30+dy = 4.97 -> 0.03 short
  check("two sides both marginal: reported marginal on both, nothing confirmed", corner.marginal && corner.needs.left === 0 && corner.needs.top === 0 && corner.worst.left === 1 && corner.worst.top === 1, JSON.stringify(corner.worst)); }

console.log("4. the decision is unchanged: identical to the previous rule on 4000 random scenes, all four sides, all statuses");
{ let seed = 4242; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const legacy = (frames: TrackFrame[], edges: RegionEdges) => {
    const b = [40, 30, 59, 49], violations: Array<{ frame: number; over: SideAmounts }> = [], worst: SideAmounts = { left: 0, top: 0, right: 0, bottom: 0 }; let checked = 0;
    frames.forEach((f, t) => {
      if (f.anchor < 0 || f.status === "lost" || f.status === "absent" || f.status === "uncertain") return; checked++;
      const dx = f.status === "keyframe" ? 0 : f.dx, dy = f.status === "keyframe" ? 0 : f.dy;
      const over = { left: edges.left ? Math.max(0, Math.ceil(C - (b[0] + dx))) : 0, top: edges.top ? Math.max(0, Math.ceil(C - (b[1] + dy))) : 0, right: edges.right ? Math.max(0, Math.ceil(b[2] + dx - (W - 1 - C))) : 0, bottom: edges.bottom ? Math.max(0, Math.ceil(b[3] + dy - (H - 1 - C))) : 0 };
      if (over.left || over.top || over.right || over.bottom) { violations.push({ frame: t, over }); for (const k of ["left", "top", "right", "bottom"] as const) if (over[k] > worst[k]) worst[k] = over[k]; }
    }); return { ok: violations.length === 0, violations, worst, checked };
  };
  const STAT: TrackFrame["status"][] = ["keyframe", "tracked", "tracked", "interpolated", "reentry", "uncertain", "lost", "absent"];
  let diff = 0, needsAboveWorst = 0, needsNeg = 0, marginalWithNeeds = 0, exactBad = 0;
  for (let i = 0; i < 4000; i++) {
    const n = 1 + Math.floor(rnd() * 10), frames = Array.from({ length: n }, () => fr(STAT[Math.floor(rnd() * STAT.length)], (rnd() - 0.5) * 120, (rnd() - 0.5) * 100, rnd() < 0.03 ? -1 : 0));
    const edges: RegionEdges = { left: rnd() < 0.8, top: rnd() < 0.8, right: rnd() < 0.8, bottom: rnd() < 0.8 };
    const a = checkContainment(res(frames), edges, C), b = legacy(frames, edges);
    if (a.ok !== b.ok || a.checked !== b.checked || JSON.stringify(a.worst) !== JSON.stringify(b.worst) || JSON.stringify(a.violations.map((v) => ({ frame: v.frame, over: v.over }))) !== JSON.stringify(b.violations)) diff++;
    for (const k of ["left", "top", "right", "bottom"] as const) { if (a.needs[k] > a.worst[k]) needsAboveWorst++; if (a.needs[k] < 0) needsNeg++; }
    if (a.marginal && (a.needs.left + a.needs.top + a.needs.right + a.needs.bottom) !== 0) marginalWithNeeds++;
    if (a.exact !== a.violations.every((v) => frames[v.frame].status === "keyframe")) exactBad++;
  }
  check("ok, checked, violations (frame + whole-pixel over) and worst are identical to the previous rule in all 4000 random scenes", diff === 0, `${diff} differences`);
  check("needs never exceeds the conservative worst, is never negative; exact/marginal flags are consistent", needsAboveWorst === 0 && needsNeg === 0 && marginalWithNeeds === 0 && exactBad === 0); }

console.log("5. accuracy ledger: tracker error up to ±0.096 px on whole-pixel truths, and sub-pixel truths");
{ let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const ERR = 0.096; let n = 0, under = 0, over = 0, worstOver = 0, accepted = 0, refusedTrue5 = 0, k0total = 0, marginalAt5 = 0, wrongAccept = 0, claim1At5 = 0, needsExact = 0, kinds = 0;
  for (let i = 0; i < 30000; i++) {
    const k = Math.floor(rnd() * 9) - 1;                      // true shortfall in whole pixels: -1 (a pixel to spare) .. 7 ; true room = 5 - k
    const e = (rnd() * 2 - 1) * ERR, room = 5 - k, a = checkContainment(res([fr("tracked", leftRoom(room + e), 0)]), ALL, C); n++;
    if (k === 0) k0total++;
    if (a.ok) { accepted++; if (k > 0) wrongAccept++; continue; }       // an integer truth with a real shortfall must never be accepted
    if (k === 0) { refusedTrue5++; if (a.marginal) marginalAt5++; if (a.needs.left >= 1) claim1At5++; continue; }
    // genuine violation (k >= 1): the message number must be exactly right on whole-pixel truths, the conservative worst is right or one too big, never too small
    kinds++; if (a.needs.left === k) needsExact++; if (a.needs.left < k || a.worst.left < k) under++; if (a.worst.left > k) { over++; worstOver = Math.max(worstOver, a.worst.left - k); }
  }
  check("no genuinely undersized region (true shortfall ≥ 1 px) is ever accepted", wrongAccept === 0, `${n} cases`);
  check(`genuine shortfalls (${kinds}): the displayed 'needs' equals the true shortfall every time (the old rounded-up value was 1 too big in ${over} of them)`, needsExact === kinds && over > 0, `exact ${needsExact}/${kinds}`);
  check("no genuine shortfall is under-reported by either number (worst or needs)", under === 0);
  check(`conservative worst over-reports by at most 1 px (max ${worstOver})`, worstOver <= 1);
  check(`true room exactly 5 px: ${refusedTrue5} of ${k0total} refused by tracker noise alone; every such refusal is reported marginal with 0 confirmed px, none claims 'one more pixel'`, refusedTrue5 > 0 && marginalAt5 === refusedTrue5 && claim1At5 === 0, `marginal ${marginalAt5}/${refusedTrue5}`);
  // sub-pixel truths: needs never below ceil(true − 0.2) and never above ceil(true)
  let bad = 0, m = 0; for (let i = 0; i < 20000; i++) {
    const s = rnd() * 6, e = (rnd() * 2 - 1) * ERR, a = checkContainment(res([fr("tracked", leftRoom(C - s + e), 0)]), ALL, C);
    if (a.ok) { if (s > ERR + 1e-9) bad++; continue; } m++;
    if (a.needs.left < Math.ceil(s - 0.2 - 1e-9) || a.needs.left > Math.ceil(s) + 0) bad++;
  }
  check(`sub-pixel truths (${m} refusals): needs stays within [ceil(true−0.2), ceil(true)]; nothing with a shortfall above the tracker noise is accepted`, bad === 0, `${bad} out of range`); }

console.log(`\n${pass}/${pass + fail} passed${fail ? "  FAILED: " + failures.join("; ") : ""}`);
process.exit(fail ? 1 : 0);
