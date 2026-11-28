// Stage 2 / M4 fix 1: "the whole object must be inside the working area", end to end in headless Chrome (real ffmpeg.wasm, workers).
// Ground truth: tests/video-cleanup/gen_contain.py (fixed camera, red disc on chosen paths; exact clean frames and exact object masks).
//   node tests/video-cleanup-containment.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { startVite, launch } from "./lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname, FX = ROOT + "tests/out/vc-contain/", OUT = ROOT + "tests/out/vc-contain-out/";
mkdirSync(FX, { recursive: true }); mkdirSync(OUT, { recursive: true });
const sh = (c, a) => { const r = spawnSync(c, a, { encoding: "utf8", maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`${c} ${a.join(" ")}\n${r.stderr}`); return r.stdout; };
if (!existsSync(FX + "inside.mp4") || !existsSync(FX + "graze_top_8_k0.u8")) sh("python3", ["-I", ROOT + "tests/video-cleanup/gen_contain.py", FX]);
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const REGION = { x: 200, y: 100, w: 240, h: 160 }, MARGIN = 4, CLEAR = 5;   // CLEAR must equal margin + CLEARANCE_EXTRA (1): the cleaned area (object + margin) must fit and stay off the border
const evalPy = (name, file) => JSON.parse(sh("python3", ["-I", ROOT + "tests/video-cleanup/contain_eval.py", FX, name, file]));

const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const workers = () => browser.targets().filter((t) => t.type() === "worker").length;
async function run(name, { region = REGION, opts, req } = {}) {
  const file = FX + name + ".mp4", h0 = sha(file), w0 = workers();
  const r = await page.evaluate((c) => window.cleanScenario(c), { fixture: `../out/vc-contain/${name}.mp4`, region, maskKeyframes: [{ frame: 0, path: `vc-contain/${name}_k0.u8` }], opts, req });
  await new Promise((s) => setTimeout(s, 250));
  r.sameOriginal = r.shaBefore === r.shaAfter && sha(file) === h0; r.workersLeft = workers() - w0;
  if (r.ok) { r.file = OUT + name + ".mp4"; writeFileSync(r.file, Buffer.from(r.b64, "base64")); r.b64 = undefined; r.ev = evalPy(name, r.file); }
  return r;
}
// the frames on which the TRUE object (exact ground truth) is closer than CLEAR to an interior border of `region`
function trueBad(name, region = REGION) {
  const m = JSON.parse("[]"); const raw = readFileSync(FX + name + "_mask.npy"); // npy: parse header
  const hl = raw.readUInt16LE(8), data = raw.subarray(10 + hl), W = 640, H = 360, N = data.length / (W * H), bad = [];
  for (let t = 0; t < N; t++) { let x0 = W, y0 = H, x1 = -1, y1 = -1; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (data[t * W * H + y * W + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) continue; if (x0 < region.x + CLEAR || y0 < region.y + CLEAR || x1 > region.x + region.w - 1 - CLEAR || y1 > region.y + region.h - 1 - CLEAR) bad.push(t); }
  return bad;
}
const refusalSafe = (r) => !r.ok && !r.b64 && r.sameOriginal && r.pool?.alive === 0 && r.pool?.terminated && r.engineReady === false && r.workersLeft === 0;

// ───────────── A. calibration of the clearance: nearest approach d px to the top border, with the check OFF, and with it ON ─────────────
console.log("\nCALIBRATION  d = room between the object and the top border of the working area (mask margin 4)");
const calib = [];
for (let d = 0; d <= 8; d++) {
  const off = await run(`graze_top_${d}`, { opts: { debug: { noContainment: true } } });
  const on = await run(`graze_top_${d}`);
  calib.push({ d, offOk: off.ok, offRed: off.ev?.red_left_max, offHalo: off.ev?.halo_max, onOutcome: on.ok ? "ok" : on.code });
  ok(`d=${d}: check OFF run ${off.ok ? "finished" : "failed " + off.code}; leftover red ${off.ev?.red_left_max}, halo ${off.ev?.halo_max}; check ON → ${on.ok ? "accepted" : on.code}`, true);
  if (on.ok) ok(`d=${d}: every ACCEPTED case is clean (red 0, halo 0, status ok)`, on.status === "ok" && on.ev.red_left_max === 0 && on.ev.halo_max === 0, JSON.stringify(on.ev));
  else ok(`d=${d}: refusal is safe (no output, original unchanged, workers 0, ffmpeg down) and says what to do`, refusalSafe(on) && on.code === "region_clipped" && /Enlarge the working area/.test(on.message), on.message?.slice(0, 120));
}
// the disc's extreme pixel is (d+1) px from the border ("room")
const clean = calib.filter((c) => c.offOk && c.offRed === 0 && c.offHalo === 0).map((c) => c.d + 1); const minRoom = clean.length ? Math.min(...clean) : null;
console.table(calib);
ok(`calibration: with the check OFF the cleanup is clean from ${minRoom} px of room (leftover halo below that); the check requires ${CLEAR} px = measured minimum + 2 px safety (1 of them because the margin-dilated mask must not touch the border)`, minRoom !== null && minRoom + 1 <= CLEAR, "");
ok("calibration: everything below the requirement is refused, everything at or above it accepted", calib.every((c) => (c.d + 1 < CLEAR) === (c.onOutcome === "region_clipped") && (c.d + 1 >= CLEAR) === (c.onOutcome === "ok")));
ok("calibration: no case with leftover (red or halo) is accepted by the check", calib.every((c) => c.onOutcome !== "ok" || (c.offRed === 0 && c.offHalo === 0)));

// ───────────── B. behaviour ─────────────
console.log("\nBEHAVIOUR");
const inside = await run("inside");
ok("object fully inside: succeeds, status ok, no red left, no halo", inside.ok && inside.status === "ok" && inside.ev.red_left_max === 0 && inside.ev.halo_max === 0, inside.ok ? "" : inside.code + ": " + inside.message);
ok("object fully inside: pixels outside the selection identical before encoding", inside.ok && inside.hook.outsideDiff === 0);
for (const [name, side] of [["cross_top", "top"], ["cross_bottom", "bottom"], ["cross_left", "left"], ["cross_right", "right"], ["cross_corner", "top and left"]]) {
  const must = trueBad(name), r = await run(name);
  ok(`${name}: refused as region_clipped, no output, original unchanged, workers 0, ffmpeg torn down`, refusalSafe(r) && r.code === "region_clipped", `${r.code}`);
  const got = new Set(r.details?.frames ?? []);
  ok(`${name}: every frame where the true object is too close/crossing is reported (${must.length} true, ${got.size} reported)`, must.every((t) => got.has(t)) && got.size <= must.length + 4);
  // (wording changed with Test-3A remaining fix 4: these are TRACKED positions, so the message names frames and sides and says the position cannot be confirmed, but gives no pixel count)
  ok(`${name}: message names the frames and the side(s), says the position cannot be confirmed (no pixel count), says nothing was saved, gives a suggested area`, /frames? \(/.test(r.message) && /cannot be confirmed/.test(r.message) && !/\d+ px (at|more)/.test(r.message) && !/needs (at least |about )?\d/.test(r.message) && /Nothing was cleaned up or saved/.test(r.message) && !!r.details?.suggestedRegion, r.message?.slice(0, 200));
  for (const s of side.split(" and ")) ok(`${name}: names the ${s} side`, new RegExp(`boundary \\([^)]*\\b${s}\\b`).test(r.message));
  if (r.details?.suggestedRegion) {
    const again = await run(name, { region: r.details.suggestedRegion });
    ok(`${name}: re-running with the SUGGESTED area succeeds, status ok, no red left, no halo (closed loop)`, again.ok && again.status === "ok" && again.ev.red_left_max === 0 && again.ev.halo_max === 0, again.ok ? JSON.stringify(r.details.suggestedRegion) + " " + JSON.stringify(again.ev) + " " + again.status : again.code + ": " + again.message?.slice(0, 120));
  }
}
{ const r = await run("leave_reenter");
  ok("object leaves the area and re-enters: never ok (refused), no output, original unchanged, workers 0", refusalSafe(r) && (r.code === "region_clipped" || r.code === "tracking_unresolved"), `${r.code}: ${r.message?.slice(0, 140)}`); }
{ const big = { x: 120, y: 20, w: 400, h: 320 }, r = await run("leave_reenter", { region: big });
  ok("leave/re-enter with an area that contains the whole path: tracking decides (never silently ok with leftovers)", r.ok ? r.ev.red_left_max === 0 : refusalSafe(r), r.ok ? `ok, red ${r.ev.red_left_max}` : `${r.code}`); }
// the working area touching the video border is not "clipped": that side is exempt
{ const r = await run("inside", { region: { x: 0, y: 100, w: 440, h: 160 } });
  ok("working area whose left side is the video border: that side is exempt, cleanup succeeds", r.ok && r.status === "ok" && r.ev.red_left_max === 0, r.ok ? "" : `${r.code}: ${r.message}`); }
// the extra mask margin counts: a larger margin needs more room
{ const r = await run("graze_top_6", { req: { maskMargin: 8 } });
  ok("larger mask margin (8) needs more room: d=6 is refused, naming the top boundary", refusalSafe(r) && r.code === "region_clipped" && /boundary \([^)]*\btop\b/.test(r.message) && !/\d+ px (at|more)/.test(r.message), r.message?.slice(0, 120)); }
// suggested area helper
{ const s = await page.evaluate(() => window.C.suggestRegion({ x: 200, y: 100, w: 240, h: 160 }, { left: 0, top: 16, right: 0, bottom: 0 }, 640, 360));
  ok("suggestRegion grows only the short side (top 16+4 slack, even-aligned), inside the video", s.x === 200 && s.y === 80 && s.w === 240 && s.h === 180, JSON.stringify(s));
  const c = await page.evaluate(() => window.C.suggestRegion({ x: 10, y: 100, w: 240, h: 160 }, { left: 50, top: 0, right: 0, bottom: 0 }, 640, 360));
  ok("suggestRegion never leaves the video (left clamps at 0)", c.x === 0 && c.w === 250, JSON.stringify(c)); }
{ const lim = await page.evaluate(() => { try { throw window.C.__clipped; } catch { return null; } });
  const r = await run("cross_top", { opts: { limits: { maxRegionPixels: 240 * 160 + 100 } } });
  ok("when the suggested area would exceed the device limit the message says to trim or select less (no impossible advice)", refusalSafe(r) && r.code === "region_clipped" && r.details.suggestionFits === false && /Trim the clip|select a smaller/.test(r.message), r.message?.slice(0, 200)); }

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
