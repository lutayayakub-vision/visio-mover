// Stage 2 / M4 fix 2: motion certification end to end in headless Chrome (real ffmpeg.wasm, workers, the real certificate).
// Fixtures: tests/video-cleanup/gen_motion.py (exact clean frames and object masks). The statistical gates are in tests/motion-sweep.ts.
//   node tests/video-cleanup-motion.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { startVite, launch } from "./lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname, FX = ROOT + "tests/out/vc-motion/", OUT = ROOT + "tests/out/vc-motion-out/";
mkdirSync(FX, { recursive: true }); mkdirSync(OUT, { recursive: true });
const sh = (c, a) => { const r = spawnSync(c, a, { encoding: "utf8", maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`${c} ${a.join(" ")}\n${r.stderr}`); return r.stdout; };
if (!existsSync(FX + "tr_s2_d0.mp4") || !existsSync(FX + "steady_then_zoom.mp4")) sh("python3", ["-I", ROOT + "tests/video-cleanup/gen_motion.py", FX]);
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const W = 640, H = 360, N = 60, REGION = { x: 30, y: 36, w: 580, h: 240 };

// full-frame keyframe masks (exact) at the given absolute frames, written as <name>_<tag>k<frame>.u8
function writeKeys(name, frames, tag = "") {
  const b = readFileSync(FX + name + "_mask.npy"), hl = b.readUInt16LE(8), d = b.subarray(10 + hl), rowB = W / 8;
  return frames.map((f) => { const m = Buffer.alloc(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) m[y * W + x] = (d[(f * H + y) * rowB + (x >> 3)] >> (7 - (x & 7))) & 1; writeFileSync(`${FX}${name}_${tag}k${f}.u8`, m); return { frame: f, path: `vc-motion/${name}_${tag}k${f}.u8` }; });
}
const evalPy = (name, file, start = 0) => JSON.parse(sh("python3", ["-I", ROOT + "tests/video-cleanup/motion_eval.py", FX, name, file, String(start)]));

const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const workers = () => browser.targets().filter((t) => t.type() === "worker").length;
async function run(name, { req, range, tag = "", keys, opts, start = 0 } = {}) {
  const file = FX + name + ".mp4", h0 = sha(file), w0 = workers();
  const kf = writeKeys(name, keys ?? [start, start + 30], tag).map((k) => ({ ...k, frame: k.frame - start }));
  const r = await page.evaluate((c) => window.cleanScenario(c), { fixture: `../out/vc-motion/${name}.mp4`, region: REGION, maskKeyframes: kf, range, req, opts });
  await new Promise((s) => setTimeout(s, 250));
  r.sameOriginal = r.shaBefore === r.shaAfter && sha(file) === h0; r.workersLeft = workers() - w0;
  if (r.ok) { r.file = OUT + name + (tag || "") + ".mp4"; writeFileSync(r.file, Buffer.from(r.b64, "base64")); r.b64 = undefined; r.ev = evalPy(name, r.file, start); }
  return r;
}
const refusalSafe = (r) => !r.ok && !r.b64 && r.sameOriginal && r.pool?.alive === 0 && r.pool?.terminated && r.engineReady === false && r.workersLeft === 0;
const NOISY_ERR = 12;   // the truth frames of the noisy clips carry sigma-9 sensor noise that no reconstruction can reproduce (the sweep measures excess over each clip's own floor)
const BUDGET_ERR = 4.5;   // mean abs error inside the cleaned area, levels (codec floor of these clips is ~2; see motion_calibration.json)

console.log("\nA. CONTROLS: plain pans (whole pixels per frame, several directions/speeds) are certified and cleaned");
for (const n of ["tr_s0_d0", "tr_s2_d0", "tr_s3_d90", "tr_s6_d180", "tr_tex_waves", "trn_s2_d0_n9"]) {
  const r = await run(n);
  ok(`${n}: certified, cleaned, status ok`, r.ok && r.status === "ok" && r.editParams?.cleanup?.motion?.checked === true && r.editParams.cleanup.motion.ok === true, r.ok ? `motion ${JSON.stringify(r.editParams.cleanup.motion)}` : `${r.code}: ${r.message?.slice(0, 160)}`);
  if (r.ok) ok(`${n}: result within the quality budget (mean error ${r.ev.mean_err.toFixed(2)} ≤ ${n.includes("_n") ? NOISY_ERR : BUDGET_ERR}), no red left, pixels outside the selection identical before encoding`, r.ev.mean_err <= (n.includes("_n") ? NOISY_ERR : BUDGET_ERR) && r.ev.red_left_max === 0 && r.hook.outsideDiff === 0, JSON.stringify(r.ev));
}

console.log("\nB. REFUSED BY DEFAULT: every mild zoom / rotation / parallax / fractional-pan case of Test 3 and the sweep");
const MILD = [["zoom_10", /zooms/], ["zoom_20", /zooms/], ["zoom_5", /./], ["rot_1", /rotates|move by different/], ["rot_2", /rotates|move by different/], ["par_light", /different amounts/], ["par_15", /different amounts/], ["zpan_2", /zooms|different amounts/], ["rotpan_3", /rotates|different amounts/], ["tr_s0.5_d45", /fraction of a pixel/], ["tr_s1_d45", /fraction of a pixel/]];
for (const [n, why] of MILD) {
  const r = await run(n);
  ok(`${n}: refused (unsupported_camera_motion), no output, original byte-identical, workers 0, ffmpeg torn down`, refusalSafe(r) && r.code === "unsupported_camera_motion", `${r.code}`);
  ok(`${n}: message names the cause in plain words, says nothing was saved, and what to do`, why.test(r.message ?? "") && /Nothing was cleaned up or saved/.test(r.message ?? "") && /lower-quality fill|longest part|Choose that range/.test(r.message ?? ""), r.message?.slice(0, 220));
  ok(`${n}: cause and measured numbers are in the error details`, typeof r.details?.cause === "string" && Number.isFinite(r.details?.spread) && Number.isFinite(r.details?.drift), JSON.stringify({ c: r.details?.cause, s: r.details?.spread, d: r.details?.drift }));
}

console.log("\nC. FALLBACK (explicit opt-in): never presented as a normal success");
for (const n of ["zoom_10", "rot_2", "par_15", "tr_s0.5_d45"]) {
  const r = await run(n, { req: { allowSpatialFallback: true } });
  ok(`${n}: completes only as degraded, with the unsupported_motion_fallback warning in plain words`, r.ok && r.status === "degraded" && r.warnings.some((w) => w.code === "unsupported_motion_fallback" && /lower-quality/.test(w.message)), r.ok ? r.status : `${r.code}: ${r.message?.slice(0, 160)}`);
  if (r.ok) {
    ok(`${n}: metadata records the fallback (editParams.cleanup.status degraded, motion.fallback true, cause)`, r.editParams.cleanup.status === "degraded" && r.editParams.cleanup.motion.fallback === true && typeof r.editParams.cleanup.motion.cause === "string" && r.editParams.cleanup.warnings.includes("unsupported_motion_fallback"));
    ok(`${n}: object still removed (no red left), outside the selection identical, original untouched, workers gone`, r.ev.red_left_max === 0 && r.hook.outsideDiff === 0 && r.sameOriginal && r.pool.alive === 0 && r.engineReady === false, JSON.stringify(r.ev));
  }
}

console.log("\nD. SUB-RANGE SUGGESTION: steady 36 frames, then a zoom");
{ const r = await run("steady_then_zoom");
  ok("whole clip refused (never silently shortened), safe", refusalSafe(r) && r.code === "unsupported_camera_motion", `${r.code}`);
  const s = r.details?.suggestedRange;
  ok("suggestion shows the start and end frame and is inside the clip, shorter than it", !!s && s.startFrame === 0 && s.endFrame > 20 && s.endFrame <= 45 && s.endFrame < N, JSON.stringify(s));
  ok("message states the suggested start and end and that the user must choose it", !!s && new RegExp(`frames ${s.startFrame}–${s.endFrame - 1}`).test(r.message) && /Choose that range yourself/.test(r.message) && /nothing was shortened automatically/.test(r.message), r.message?.slice(0, 260));
  if (s) {
    const again = await run("steady_then_zoom", { range: { startFrame: s.startFrame, endFrame: s.endFrame }, tag: "_sub", keys: [s.startFrame, Math.min(s.endFrame - 1, s.startFrame + 20)], start: s.startFrame });
    ok("cleaning exactly the suggested range (explicit approval) is certified and succeeds, status ok", again.ok && again.status === "ok" && again.frames === s.endFrame - s.startFrame, again.ok ? `${again.frames} frames` : `${again.code}: ${again.message?.slice(0, 200)}`);
    if (again.ok) ok(`suggested range result within the quality budget (mean error ${again.ev.mean_err.toFixed(2)} ≤ ${BUDGET_ERR}), no red left`, again.ev.mean_err <= BUDGET_ERR && again.ev.red_left_max === 0, JSON.stringify(again.ev));
  } }
{ const r = await run("zoom_80");
  ok("strong zoom throughout: refused without any range suggestion (no safe part exists)", refusalSafe(r) && !r.details?.suggestedRange && /lower-quality fill/.test(r.message), r.message?.slice(0, 200)); }

console.log("\nE. cancel during the motion check: everything torn down");
{ const w0 = workers(); const kf = writeKeys("tr_s2_d0", [0, 30]);
  const r = await page.evaluate((c) => window.cleanScenario(c), { fixture: "../out/vc-motion/tr_s2_d0.mp4", region: REGION, maskKeyframes: kf, abort: { phase: "track", minFraction: 0.2 } });
  await new Promise((s) => setTimeout(s, 250));
  ok("cancelled while checking/tracking: cancelled, no output, workers 0, ffmpeg down, original unchanged", !r.ok && r.code === "cancelled" && r.pool?.alive === 0 && r.engineReady === false && workers() - w0 === 0 && r.shaBefore === r.shaAfter, `${r.code} reject ${r.rejectMs && Math.round(r.rejectMs)} ms`); }

console.log("\nF. cost of the extra pass");
{ const r = await run("tr_s2_d0");
  const certMs = r.stats?.ms?.certify, total = r.stats?.ms?.total;
  console.log(`  tr_s2_d0 (60 frames 640x360, region 580x240): certify ${Math.round(certMs)} ms of ${Math.round(total)} ms total (${(100 * certMs / total).toFixed(1)}%), JS heap peak ${(r.heapPeak / 1048576).toFixed(0)} MB`);
  ok("extra pass is a small share of the total job (< 25%)", certMs / total < 0.25, `${(100 * certMs / total).toFixed(1)}%`); }

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
