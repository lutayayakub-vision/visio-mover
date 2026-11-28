// Stage 2 / M4 Test-3A fix 3: honest refusal messages for the object-clearance rule, end to end in headless Chrome (real ffmpeg.wasm, workers).
// TEST KIND: INTEGRATION on SYNTHETIC fixtures (real pipeline, real ffmpeg.wasm). Expected values here come from the fixture design; the independent per-frame ground-truth check of all four sides and corners is tests/video-cleanup-groundtruth.test.mjs.
// The 5 px rule and every accept/refuse decision are unchanged (tests/video-cleanup-containment.test.mjs, tests/containment.test.ts); this checks what the user is TOLD.
// Fixtures: tests/video-cleanup/gen_contain.py (fixed camera, red disc grazing the top border of the working area at a chosen distance d: true room = d + 1 px).
//   node tests/video-cleanup-clearance.test.mjs      (~4 min)
import { mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { startVite, launch } from "./lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname, FX = ROOT + "tests/out/vc-contain/";
mkdirSync(FX, { recursive: true });
const sh = (c, a) => { const r = spawnSync(c, a, { encoding: "utf8", maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`${c} ${a.join(" ")}\n${r.stderr}`); return r.stdout; };
if (!existsSync(FX + "inside.mp4") || !existsSync(FX + "graze_top_8_k0.u8")) sh("python3", ["-I", ROOT + "tests/video-cleanup/gen_contain.py", FX]);
const REGION = { x: 200, y: 100, w: 240, h: 160 };
const FX2 = ROOT + "tests/out/vc-clearance/", REG2 = { x: 200, y: 40, w: 260, h: 280 };   // working area of the L-sprite fixtures (all four sides inside the video)
mkdirSync(FX2, { recursive: true });
if (!existsSync(FX2 + "edge_right_5.mp4") || !existsSync(FX2 + "corner_br_5_5_k30.u8")) sh("python3", ["-I", ROOT + "tests/video-cleanup/gen_clearance.py", FX2]);

const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const run = (name, { extraKeys = [], clearanceExtra } = {}) => page.evaluate((c) => window.cleanScenario(c), { fixture: `../out/vc-contain/${name}.mp4`, region: REGION, maskKeyframes: [{ frame: 0, path: `vc-contain/${name}_k0.u8` }, ...extraKeys], opts: clearanceExtra === undefined ? undefined : { debug: { clearanceExtra } } });

console.log("\nA. a real shortfall on TRACKED positions (default 5 px rule; SYNTHETIC fixtures): refused as before, but the message gives NO pixel count, because the tracker's estimate is not a reliable number");
for (const d of [0, 1, 2, 3]) {
  const r = await run(`graze_top_${d}`), k = 4 - d;   // true room d+1, required 5
  ok(`room ${d + 1} px (true shortfall ${k}): refused as region_clipped, unconfirmed (needs 0, estimated, marginal), and the message states NO pixel count`, !r.ok && r.code === "region_clipped" && Object.values(r.details.needs).every((v) => v === 0) && r.details.exact === false && r.details.marginal === true && /cannot be confirmed/.test(r.message) && !/\d+ px (at|more)/.test(r.message) && !/needs (at least |about )?\d/.test(r.message) && !/about \d+ px/.test(r.message), `needs ${JSON.stringify(r.details?.needs)} worst ${JSON.stringify(r.details?.worst)} :: ${r.message?.slice(130, 330)}`);
  ok(`room ${d + 1} px: the conservative whole-pixel 'worst' (which sizes the suggestion) is never below the true shortfall, at most 1 above; suggestion offered`, r.details.worst.top >= k && r.details.worst.top <= k + 1 && !!r.details.suggestedRegion && r.details.suggestionFits === true, `worst ${r.details?.worst?.top}`);
}

console.log("\nB. true room EXACTLY 5 px (the requirement; SYNTHETIC): tracker sub-pixel noise decides; a refusal there is unconfirmed and never says '1 more pixel'; marking the closest frame makes it exact and accepted");
const run2 = (name, keys = [0]) => page.evaluate((c) => window.cleanScenario(c), { fixture: `../out/vc-clearance/${name}.mp4`, region: REG2, maskKeyframes: keys.map((f) => ({ frame: f, path: `vc-clearance/${name}_k${f}.u8` })) });
let refusedMarginal = 0, acceptedAtEdge = 0;
for (const name of ["edge_left_5", "edge_right_5", "edge_top_5", "edge_bottom_5", "corner_tl_5_5", "corner_tr_5_5", "corner_bl_5_5", "corner_br_5_5"]) {
  const r = await run2(name);
  if (r.ok) { acceptedAtEdge++; ok(`${name}: true room 5 px - accepted (status ok)`, r.status === "ok"); continue; }
  refusedMarginal++;
  ok(`${name}: refused by noise alone → reported as unconfirmed (nothing confirmed, needs 0, estimated); the message never claims one more pixel is needed`, r.code === "region_clipped" && r.details.marginal === true && r.details.exact === false && Object.values(r.details.needs).every((v) => v === 0) && !/needs (at least |about )?\d+ px/.test(r.message) && /cannot be confirmed/.test(r.message) && !/within about a pixel/.test(r.message) && Object.values(r.details.worst).some((v) => v === 1), `worst ${JSON.stringify(r.details?.worst)} :: ${r.message?.slice(0, 300)}`);
  ok(`${name}: the message offers both ways out (suggested larger area, or mark the object where it is closest to the edge: a marked frame is exact), and the suggestion fits`, /Enlarge the working area to/.test(r.message) && /mark the object yourself/.test(r.message) && /marked frame is exact/.test(r.message) && r.details.suggestionFits === true);
  const again = await run2(name, [0, 30]);   // frame 30 is the closest approach: marking it makes that position the user's own
  ok(`${name}: following the advice (also marking frame 30, the closest approach) is accepted, status ok`, again.ok && again.status === "ok", again.ok ? "" : `${again.code}: ${again.message?.slice(0, 200)}`);
  const sug = r.details.suggestedRegion, viaSug = await page.evaluate((c) => window.cleanScenario(c), { fixture: `../out/vc-clearance/${name}.mp4`, region: sug, maskKeyframes: [{ frame: 0, path: `vc-clearance/${name}_k0.u8` }] });
  ok(`${name}: following the other advice (the suggested larger area) is accepted, status ok`, viaSug.ok && viaSug.status === "ok", viaSug.ok ? "" : `${viaSug.code}: ${viaSug.message?.slice(0, 200)}`);
}
ok(`the exact-5 px cases produced real evidence: ${refusedMarginal} marginal refusals, ${acceptedAtEdge} acceptances (same code path as before this change)`, refusedMarginal >= 1);

console.log("\nC. final safety net (END TO END, synthetic fixtures): generic refusal, no invented geometry");
// At the default clearance (margin + 1) the net is unreachable (tests/safety-net.test.ts shows this by property; here no default-setting run ever reports it).
// It becomes reachable when the clearance equals the margin (debug.clearanceExtra 0): graze_top_3 (true room 4) passes containment but its cleaned area touches the border.
let netAtDefault = 0;
for (const d of [0, 1, 2, 3, 4]) { const r = await run(`graze_top_${d}`); if (r.details?.safetyNet) netAtDefault++; }
ok("default settings: none of 5 grazing runs reaches the safety net (it is not reachable by an ordinary user)", netAtDefault === 0);
const net = await run("graze_top_3", { clearanceExtra: 0 });
ok("reachable configuration (clearanceExtra 0): refused as region_clipped with safetyNet true", !net.ok && net.code === "region_clipped" && net.details?.safetyNet === true, `${net.code} ${net.message?.slice(0, 120)}`);
ok("it carries no invented geometry: no worst, no needs, no suggested area, suggestionFits false, not labelled exact", net.details && !("worst" in net.details) && !("needs" in net.details) && !("exact" in net.details) && net.details.suggestedRegion === null && net.details.suggestionFits === false);
ok("the message is generic: names frames, says it cannot say how much room is needed, asks to enlarge the area or mark the object; no pixel numbers, no 'Enlarge the working area to x'", /reaches the border/.test(net.message ?? "") && /cannot be determined/.test(net.message) && /Enlarge the working area, or mark the object/.test(net.message) && !/\d+ px/.test(net.message) && !/working area to x/.test(net.message), net.message?.slice(0, 260));
ok("only measured sides are mentioned (the top, where the object grazes), never the old fabricated 2 px on all four sides", net.details?.sides?.join() === "top" && /top border/.test(net.message) && !/left|right|bottom/.test(net.message.replace(/[^.]*Enlarge[^.]*\./, "")) && !/2 px/.test(net.message), JSON.stringify(net.details?.sides));
ok("the refusal is clean: no engine left running, nothing produced", net.engineReady === false && (net.pool === null || net.pool.alive === 0), JSON.stringify(net.pool));

// (keyframe exactness itself is pinned in tests/containment-report.test.ts: a violation ON a keyframe reports the exact whole-pixel shortfall)

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
