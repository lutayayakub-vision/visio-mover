// Stage 2 / M4 Test-3A fix 2: a suggested working area is called "fitting" only when the real planner would accept it (pixels, memory AND projected time).
// TEST KIND: part A is a PROPERTY test that compares suggestionFits with planCleanup; both call the shared checkRegionLimits, so A checks the wiring and consistency, NOT the limits themselves (partly self-referential). Part B (exact time boundary) is a unit check; part C is INTEGRATION on a SYNTHETIC clip and is the independent evidence.
// Runs in headless Chrome (the module imports ffmpeg.wasm assets); the closed-loop part also runs the real pipeline.
//   node tests/video-cleanup-limits.test.mjs      (~2 min)
import { readFileSync } from "node:fs";
import { startVite, launch } from "./lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname, RAW = ROOT + "tests/out/vc-raw/";
const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };

console.log("\nA. property: suggestionFits  <=>  planCleanup accepts the suggested area (random areas, shortfalls, frame counts, workers, limits, time scales)");
const prop = await page.evaluate(() => {
  const C = window.C; let seed = 987654321; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }, ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const res = { cases: 0, fitsTrue: 0, fitsFalse: 0, byTime: 0, byPixels: 0, byMemory: 0, noSug: 0, mismatch: [], notNormalized: 0, blockedMismatch: 0, tooSlowFitsTrue: 0 };
  for (let i = 0; i < 6000; i++) {
    const W = ri(8, 960) * 2, H = ri(8, 540) * 2, N = ri(1, 300), workers = ri(1, 4), timeScale = [0.5, 1, 1, 2, 3][ri(0, 4)];
    const rw = ri(16, Math.max(16, W - 8)), rh = ri(16, Math.max(16, H - 8)), rx = ri(0, W - rw), ry = ri(0, H - rh);
    const region = C.normalizeRegion({ x: rx, y: ry, w: rw, h: rh }, W, H);
    const worst = { left: rnd() < 0.5 ? ri(1, 60) : 0, top: rnd() < 0.5 ? ri(1, 60) : 0, right: rnd() < 0.5 ? ri(1, 60) : 0, bottom: rnd() < 0.5 ? ri(1, 60) : 0 };
    if (!worst.left && !worst.top && !worst.right && !worst.bottom) worst.right = ri(1, 30);
    const base = C.cleanupVideoLimits({ mobile: false, maxFileBytes: 5e7, maxMinutesComfortable: 5 }, workers + 1);
    const limits = { ...base, workers, maxSeconds: 1e9, maxFrames: 1e9, maxWidth: 1e6, maxHeight: 1e6, maxFileBytes: 1e12, maxKeyframes: 99,
      maxRegionPixels: [60_000, 200_000, 500_000, 2_000_000][ri(0, 3)], rawBudgetBytes: [10, 30, 72, 240][ri(0, 3)] * 1048576, maxMinutes: [0.02, 0.1, 0.5, 2, 10][ri(0, 4)] };
    const err = C.clippedError([0], worst, region, W, H, N, limits, timeScale), d = err.details, sug = d.suggestedRegion;
    res.cases++;
    if (!sug) { res.noSug++; if (d.suggestionFits !== false) res.mismatch.push({ i, why: "no suggestion but fits" }); continue; }
    const n = C.normalizeRegion(sug, W, H); if (n.x !== sug.x || n.y !== sug.y || n.w !== sug.w || n.h !== sug.h) res.notNormalized++;
    const info = { duration: N / 30, width: W, height: H, fps: 30, hasAudio: false, vcodec: "h264", acodec: null };
    let planErr = null;
    try { C.planCleanup({ size: 1000 }, info, { region: sug, keyframes: [{ frame: 0 }] }, limits, timeScale); } catch (e) { planErr = e; }
    const planOk = !planErr;
    if (d.suggestionFits !== planOk) res.mismatch.push({ i, fits: d.suggestionFits, planOk, planCode: planErr?.code, N, W, H, sug, workers, timeScale, maxMinutes: limits.maxMinutes });
    if (planOk) { res.fitsTrue++; if (d.suggestionBlocked !== null) res.blockedMismatch++; }
    else {
      res.fitsFalse++; if (planErr.code === "would_be_too_slow") res.byTime++; else if (/megapixels; the limit/.test(planErr.message)) res.byPixels++; else res.byMemory++;
      if (!d.suggestionBlocked || d.suggestionBlocked.code !== planErr.code) res.blockedMismatch++;
      if (planErr.code === "would_be_too_slow" && d.suggestionFits) res.tooSlowFitsTrue++;
    }
  }
  return res;
});
ok(`6000 random cases: suggestionFits equals "planCleanup accepts the suggested area" in every case (${prop.mismatch.length} mismatches)`, prop.mismatch.length === 0, JSON.stringify(prop.mismatch.slice(0, 2)));
ok(`all three limits were really exercised (fits ${prop.fitsTrue}, refused by time ${prop.byTime}, by pixels ${prop.byPixels}, by memory ${prop.byMemory}, no suggestion ${prop.noSug})`, prop.fitsTrue > 200 && prop.byTime > 200 && prop.byPixels > 200 && prop.byMemory > 200);
ok("a suggestion the planner would refuse as would_be_too_slow is never labelled as fitting", prop.tooSlowFitsTrue === 0);
ok("suggestionBlocked names exactly the refusal the planner gives (and is null when it fits); suggestions are already even-aligned and clamped", prop.blockedMismatch === 0 && prop.notNormalized === 0, `blockedMismatch ${prop.blockedMismatch} notNormalized ${prop.notNormalized}`);

console.log("\nB. exact boundary of the time limit");
const edge = await page.evaluate(() => {
  const C = window.C, W = 640, H = 360, N = 90, region = { x: 100, y: 60, w: 300, h: 200 }, worst = { left: 0, top: 0, right: 30, bottom: 0 };
  const base = { ...C.cleanupVideoLimits({ mobile: false, maxFileBytes: 5e7, maxMinutesComfortable: 5 }, 4), maxSeconds: 1e9, maxFrames: 1e9 };
  const sug = C.suggestRegion(region, worst, W, H), est = C.estimateCleanupMs(N, sug.w * sug.h, W * H, base.workers);
  const at = C.clippedError([0], worst, region, W, H, N, { ...base, maxMinutes: est / 60000 }).details, below = C.clippedError([0], worst, region, W, H, N, { ...base, maxMinutes: (est - 5) / 60000 }).details;
  const msg = C.clippedError([0], worst, region, W, H, N, { ...base, maxMinutes: (est - 5) / 60000 }).message, big = C.clippedError([0], worst, region, W, H, N, { ...base, maxRegionPixels: 1000 });
  return { at: at.suggestionFits, below: below.suggestionFits, blocked: below.suggestionBlocked?.code, msg, big: { fits: big.details.suggestionFits, code: big.details.suggestionBlocked?.code, msg: big.message } };
});
ok("projected time exactly at the limit fits (the planner refuses only when it is over); 5 ms over the limit is not fitting", edge.at === true && edge.below === false && edge.blocked === "would_be_too_slow", JSON.stringify(edge));
ok("time-blocked suggestion: the message says it would take too long, names the time and the limit, and tells what to do (and never says it is more than the device can handle)", /would take about \d+ (seconds|minutes)/.test(edge.msg) && /the limit is \d+ (seconds|minutes)/.test(edge.msg) && /Trim the clip|smaller part/.test(edge.msg) && !/more than this device can handle/.test(edge.msg) && !/Enlarge the working area to/.test(edge.msg), edge.msg.slice(0, 330));
ok("pixel-blocked suggestion keeps the existing wording and flags (suggestionFits false, blocked region_too_large)", edge.big.fits === false && edge.big.code === "region_too_large" && /more than this device can handle/.test(edge.big.msg), edge.big.msg.slice(0, 200));

console.log("\nC. real pipeline: the suggestion of a clipped run is labelled honestly, and following it behaves exactly as labelled");
const info = JSON.parse(readFileSync(RAW + "moving_object/info.json"));
const REG = { x: 40, y: 20, w: 540, h: 300 };   // the object starts inside and ends a little past the right edge (a larger jump would also lose the tracker, a separate matter)
const run = (limits, region = REG) => page.evaluate((c) => window.cleanScenario(c), { name: "moving_object", region, keyframes: [0], opts: { limits } });
const r0 = await run(undefined);
ok("(setup) the clipped run is refused as region_clipped with a suggestion that fits the default limits", !r0.ok && r0.code === "region_clipped" && r0.details?.suggestionFits === true && !!r0.details?.suggestedRegion && r0.details?.suggestionBlocked === null, `${r0.code} ${JSON.stringify(r0.details?.suggestedRegion)}`);
const sug = r0.details.suggestedRegion;
const est = await page.evaluate(({ reg, sug, N, W, H }) => { const C = window.C, L = C.cleanupVideoLimits(); return { o: C.estimateCleanupMs(N, reg.w * reg.h, W * H, L.workers), s: C.estimateCleanupMs(N, sug.w * sug.h, W * H, L.workers) }; }, { reg: REG, sug, N: info.frames, W: info.w, H: info.h });
const maxMinutes = (est.o + est.s) / 2 / 60000;
const rT = await run({ maxMinutes });
ok(`original area (est ${Math.round(est.o)} ms) is accepted by the time limit ${Math.round(maxMinutes * 60000)} ms but its suggestion (est ${Math.round(est.s)} ms) is not: still refused as region_clipped, suggestionFits FALSE with reason would_be_too_slow`, est.o < maxMinutes * 60000 && est.s > maxMinutes * 60000 && !rT.ok && rT.code === "region_clipped" && rT.details.suggestionFits === false && rT.details.suggestionBlocked?.code === "would_be_too_slow", `${rT.code} fits ${rT.details?.suggestionFits} blocked ${rT.details?.suggestionBlocked?.code}`);
ok("its message does not tell the user to enlarge to the suggested area", /would take about/.test(rT.message ?? "") && !/Enlarge the working area to/.test(rT.message ?? ""), rT.message?.slice(0, 260));
const rF = await run({ maxMinutes }, sug);
ok("following that (false) suggestion really is refused by the planner as would_be_too_slow, before any work: the label was right", !rF.ok && rF.code === "would_be_too_slow" && rF.pool === null, `${rF.code}`);
const rOk = await run(undefined, sug);
ok("under the default limits the suggestion that was labelled fitting is accepted and cleaned (status ok, 90 frames)", rOk.ok && rOk.status === "ok" && rOk.frames === 90, rOk.ok ? "" : `${rOk.code}: ${rOk.message}`);

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
