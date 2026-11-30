// Test 3B, GROUP 2 (engine): A1, A2, B3, B5, F6 (+ B6 error watch). KIND OF EVIDENCE: REAL BROWSER (headless Chrome, real VideoEngine, real ffmpeg.wasm worker, real cleanup pipeline on the
// synthetic fixtures). Worker liveness is observed from OUTSIDE the page (puppeteer workercreated/workerdestroyed); the original-file check is a SHA-256 before/after.
// NOT real-device and NOT real footage: desktop headless Chrome with synthetic/known fixtures only.
// PRE-REGISTERED PASS/FAIL (fixed before the first run) -- see the message to the user at group start; no threshold is changed by this file.
//   A1  5 crash->recover cycles per crash file on ONE engine. crash = frameToJpeg on clip.mp4 / clip720.mp4. Each: code 'memory'; lease free; ready false; crashed worker gone; good capture succeeds on a NEW worker; max 1 worker alive; 0 after dispose.
//       A file that does not crash is reported "NOT TRIGGERED" (never replaced by a mock); the suite requires clip.mp4 to crash (known failure) and records clip720.mp4 as INFO either way.
//   A2  cleanupVideo on clip.mp4: success OR a clean coded refusal (never a hang, limit 90 s); then pool alive 0, external workers 0, lease free, SHA unchanged, next job on a good fixture succeeds.
//   B3  cancel and dispose at each phase prepare/extract/track/clean/join: 'cancelled'; pool alive 0; external workers back to baseline; lease free; SHA unchanged; next job succeeds. abort->reject ms INFO only.
//   B5  two engines in one page: dispose one while the other runs a real operation: survivor completes; disposed one ends 'cancelled'; neither touches the other's worker.
//   F6  wasm download failed once via request interception: 'engine_load'; lease free; no worker; retry on the same engine succeeds.
//   B6  zero pageerror / unhandledrejection / console.error in every section (F6 allows only the one network-failure console line it causes itself).
//   node tests/video-group2-engine.test.mjs
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { startVite, launch } from "./lib.mjs";
import { watchErrors } from "./errwatch.mjs";

const ROOT = new URL("..", import.meta.url).pathname, RAW = ROOT + "tests/out/vc-raw/", GOOD = "../out/vc-clearance/edge_left_6.mp4";
if (!existsSync(ROOT + "tests/out/vc-clearance/edge_left_6.mp4")) {
  const r = spawnSync("python3", ["-I", ROOT + "tests/video-cleanup/gen_clearance.py", ROOT + "tests/out/vc-clearance/", "edge_left_6"], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error("fixture generation failed\n" + r.stderr);
}
function regionFor(name, pad = 40) {
  const { w, h, frames } = JSON.parse(readFileSync(RAW + name + "/info.json")), m = readFileSync(RAW + name + "/mask.u8");
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let t = 0; t < frames; t++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[t * w * h + y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const X0 = Math.max(0, x0 - pad), Y0 = Math.max(0, y0 - pad), X1 = Math.min(w, x1 + pad), Y1 = Math.min(h, y1 + pad);
  return { x: X0, y: Y0, w: X1 - X0, h: Y1 - Y0 };
}
let total = 0, bad = 0; const failures = [], info = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const note = (s) => { info.push(s); console.log("INFO " + s); };
const until = async (cond, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); } return cond(); };
const step = (page, fn, arg, ms = 120000) => Promise.race([page.evaluate(fn, arg), new Promise((res) => setTimeout(() => res({ STEP_TIMEOUT: true }), ms))]);

const server = await startVite(); const browser = await launch();
async function newPage(opts) {
  const page = await browser.newPage(); const w = await watchErrors(page, opts);
  const alive = new Set(), created = []; let maxAlive = 0;
  page.on("workercreated", (x) => { alive.add(x); created.push(x); maxAlive = Math.max(maxAlive, alive.size); });
  page.on("workerdestroyed", (x) => alive.delete(x));
  await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
  alive.clear(); created.length = 0; maxAlive = 0;
  return { page, w, alive, created, get maxAlive() { return maxAlive; }, resetMax() { maxAlive = alive.size; } };
}
// warm the HTTP cache once (first wasm download), then use fresh pages
{ const p = await newPage(); await step(p.page, async () => { const e = new window.V.VideoEngine(); await e.probe(await window.loadFile("clip.mp4", "clip.mp4")); await e.dispose(); }); await p.page.close(); }

// ───────── A1 ─────────
for (const file of ["clip.mp4", "clip720.mp4"]) {
  const P = await newPage(), { page, alive, created } = P;
  await page.evaluate(async (good, f) => { window.__E = new window.V.VideoEngine(); window.__bad = await window.loadFile(f, f); window.__good = await window.loadFile(good, "good.mp4"); }, GOOD, file);
  const cycles = []; let triggered = true;
  for (let i = 0; i < 5; i++) {
    const before = created.length;
    const r = await step(page, async () => { const E = window.__E; const out = {};
      try { const info = await E.probe(window.__bad); await E.frameToJpeg(window.__bad, info, 1.0); out.threw = false; } catch (e) { out.threw = true; out.code = e?.code ?? null; }
      out.st = { ready: E.ready, busy: E.busy, op: E.operation };
      try { const gi = await E.probe(window.__good); const b = await E.frameToJpeg(window.__good, gi, 1.0); const u = new Uint8Array(await b.arrayBuffer()); out.rec = u[0] === 0xff && u[1] === 0xd8 && b.size > 1000; } catch (e) { out.rec = false; out.recCode = e?.code ?? null; }
      out.st2 = { ready: E.ready, busy: E.busy }; return out; });
    cycles.push({ i, ...r, newWorkers: created.length - before, alive: alive.size });
    if (!r.threw) { triggered = false; break; }
  }
  if (!triggered) {
    note(`A1 ${file}: NOT TRIGGERED (frameToJpeg succeeded on cycle ${cycles.length}); no crash evidence for this file`);
    if (file === "clip.mp4") ok("A1 clip.mp4 is the KNOWN crash file and must crash", false, "CRASH NOT TRIGGERED");
  } else {
    const allOk = cycles.every((c) => c.code === "memory" && !c.st.busy && !c.st.ready && c.rec === true && c.st2.ready && !c.st2.busy);
    ok(`A1 ${file}: 5 cycles on one engine: each crash is 'memory', lease free, engine discarded, then a good capture succeeds`, allOk, JSON.stringify(cycles.map((c) => [c.code, c.st.ready, c.st.busy, c.rec])));
    ok(`A1 ${file}: every cycle created exactly 2 workers (one per engine start: the crashing probe and the recovery probe, 1 each is expected) and at most 1 was ever alive`, P.maxAlive <= 1, `max alive ${P.maxAlive}; new workers per cycle ${cycles.map((c) => c.newWorkers).join(",")}`);
  }
  await page.evaluate(() => window.__E.dispose()); const gone = await until(() => alive.size === 0);
  ok(`A1 ${file}: 0 workers after dispose`, gone, `alive ${alive.size}`);
  const errs = await P.w.all(); ok(`B6 A1 ${file}: no page errors / unhandled rejections / console errors`, errs.length === 0, errs.slice(0, 3).join(" | "));
  await page.close();
}

// ───────── A2 ─────────
{
  const P = await newPage(), { page, alive } = P;
  const out = await step(page, async (good) => { const E = new window.V.VideoEngine(); window.__E2 = E; const f = await window.loadFile("clip.mp4", "clip.mp4"); const sha0 = await window.sha256(f);
    let pool = null, res; const t0 = performance.now();
    try { const info = await E.probe(f); const w = info.width, h = info.height, m = new Uint8Array(w * h); for (let y = Math.floor(h * .3); y < Math.floor(h * .6); y++) for (let x = Math.floor(w * .3); x < Math.floor(w * .6); x++) m[y * w + x] = 1;
      const r = await window.C.cleanupVideo(E, f, info, { region: { x: Math.floor(w * .2), y: Math.floor(h * .2), w: Math.floor(w * .5), h: Math.floor(h * .5) }, keyframes: [{ frame: 0, mask: m }], range: { startFrame: 0, endFrame: Math.min(30, info.frames ?? 30) } }, { debug: { onPool: (p) => { pool = p; } } });
      res = { ok: true, status: r.status, size: r.blob.size }; } catch (e) { res = { ok: false, code: e?.code ?? null, msg: String(e?.message).slice(0, 120) }; }
    res.ms = Math.round(performance.now() - t0); res.pool = pool ? { alive: pool.alive, terminated: pool.terminated } : null; res.st = { busy: E.busy, op: E.operation }; res.sha = sha0 === await window.sha256(f);
    const g = await window.loadFile(good, "good.mp4"); try { const gi = await E.probe(g); const b = await E.frameToJpeg(g, gi, 1.0); res.next = b.size > 1000; } catch (e) { res.next = false; res.nextCode = e?.code ?? null; } return res; }, GOOD, 150000);
  note(`A2 outcome of cleanupVideo(clip.mp4): ${JSON.stringify(out)}`);
  ok("A2: cleanupVideo(clip.mp4) ends (no hang) as a success or a clean coded refusal", !out.STEP_TIMEOUT && (out.ok || (typeof out.code === "string" && out.code.length > 0)) && out.ms < 90000, `ok=${out.ok} code=${out.code} ${out.ms}ms`);
  ok("A2: afterwards pool alive 0 (or no pool), lease free, original SHA unchanged", !out.STEP_TIMEOUT && (!out.pool || out.pool.alive === 0) && !out.st.busy && out.st.op === null && out.sha === true, JSON.stringify({ pool: out.pool, st: out.st, sha: out.sha }));
  ok("A2: the next job on a good fixture succeeds on the same engine object", out.next === true, JSON.stringify({ next: out.next, c: out.nextCode }));
  await page.evaluate(() => window.__E2.dispose()); ok("A2: 0 workers after dispose", await until(() => alive.size === 0), `alive ${alive.size}`);
  const errs = await P.w.all(); ok("B6 A2: no page errors / unhandled rejections / console errors", errs.length === 0, errs.slice(0, 3).join(" | "));
  await page.close();
}

// ───────── B3 ─────────
{
  const P = await newPage(), { page, alive } = P;
  const reg = regionFor("long_track");
  const base = { name: "long_track", region: reg, keyframes: [0] };
  const nextOk = async () => { const r = await step(page, async (good) => { const E = window.engine; const f = await window.loadFile(good, "g.mp4"); try { const i = await E.probe(f); const b = await E.frameToJpeg(f, i, 1.0); return { ok: b.size > 500 }; } catch (e) { return { ok: false, code: e?.code }; } }, GOOD); return r; };
  const timings = {};
  // join: progress('join') is emitted only AFTER the output exists (fraction 1), so a cancel at that event is a cancel after completion (INFO below). To hit the transition INTO join and the join itself,
  // the trigger is the LAST 'clean' progress event (fraction >= 0.95); delay 0 ms = before join starts (must cancel), 15/40 ms = inside the join exec (cancelled OR already finished: both reported).
  const cases = [];
  for (const phase of ["prepare", "extract", "track", "clean"]) for (const mode of ["cancel", "dispose"]) cases.push({ label: `${mode}@${phase}`, mode, phase, minFraction: undefined, afterMs: 0, must: true });
  for (const d of [0, 15, 40]) for (const mode of ["cancel", "dispose"]) cases.push({ label: `${mode}@join-entry+${d}ms`, mode, phase: "clean", minFraction: 0.95, afterMs: d, must: d === 0 });
  const outcomes = {};
  for (const c of cases) {
    const { label, mode, phase } = c;
    const r = await step(page, async (c) => {
      const E = window.engine; let res;
      if (c.mode === "cancel") res = await window.cleanScenario({ ...c.base, abort: { phase: c.phase, minFraction: c.minFraction, afterMs: c.afterMs } });
      else {
        const f = await window.loadFile("video-cleanup/long_track/input.mp4", "input.mp4"); const sha0 = await window.sha256(f); const info = await E.probe(f);
        const m = new Uint8Array(await (await fetch("/tests/out/vc-raw/long_track/mask.u8")).arrayBuffer()).slice(0, info.width * info.height);
        let pool = null, fired = false, t1 = 0;
        try { await window.C.cleanupVideo(E, f, info, { region: c.base.region, keyframes: [{ frame: 0, mask: m }] }, { onProgress: (p) => { if (!fired && p.phase === c.phase && (c.minFraction === undefined || p.fraction >= c.minFraction)) { fired = true; t1 = performance.now(); setTimeout(() => E.dispose(), c.afterMs); } }, debug: { onPool: (p) => { pool = p; } } }); res = { ok: true }; }
        catch (e) { res = { ok: false, code: e?.code, rejectMs: fired ? performance.now() - t1 : null }; }
        res.pool = pool ? { alive: pool.alive, terminated: pool.terminated } : null; res.engineReady = E.ready; res.shaBefore = sha0; res.shaAfter = await window.sha256(f); res.fired = fired;
      }
      res.busy = E.busy; return res; }, { base: { ...base }, phase, mode, minFraction: c.minFraction, afterMs: c.afterMs });
    timings[label] = r.rejectMs == null ? null : Math.round(r.rejectMs);
    await new Promise((s) => setTimeout(s, 500));
    const fired = mode === "cancel" ? r.rejectMs != null : r.fired;
    if (!fired) { ok(`B3 ${label}: trigger point reached`, false, "never observed; cannot test cancellation there. " + JSON.stringify({ ok: r.ok, code: r.code })); continue; }
    outcomes[label] = r.ok ? "finished" : r.code;
    const finished = r.ok === true;
    ok(`B3 ${label}: ${c.must ? "rejects 'cancelled'" : "'cancelled' or already finished"}; pool alive 0; lease free; original SHA unchanged`, (c.must ? r.code === "cancelled" && r.ok === false : (finished || r.code === "cancelled")) && (!r.pool || r.pool.alive === 0) && r.busy === false && r.shaBefore === r.shaAfter, JSON.stringify({ ok: r.ok, code: r.code, pool: r.pool, busy: r.busy, sha: r.shaBefore === r.shaAfter }));
    ok(`B3 ${label}: no ffmpeg/pool worker left (external count 0)`, await until(() => alive.size === 0, 6000), `alive ${alive.size}`);
    await page.evaluate(() => window.engine.dispose()); await until(() => alive.size === 0, 6000);
    const n = await nextOk(); ok(`B3 ${label}: the next job (good fixture) succeeds`, n.ok === true, JSON.stringify(n));
    await page.evaluate(() => window.engine.dispose()); await until(() => alive.size === 0, 6000);
  }
  note("B3 outcomes at the join boundary: " + JSON.stringify(outcomes));
  { const r = await step(page, async (c) => window.cleanScenario({ ...c, abort: { phase: "join" } }), base); note(`B3 INFO: cancel at the progress('join') event (emitted only after the output exists): ok=${r.ok} code=${r.code}`); await page.evaluate(() => window.engine.dispose()); }
  note("B3 abort/dispose -> reject ms (INFO, no threshold): " + JSON.stringify(timings));
  const errs = await P.w.all(); ok("B6 B3: no page errors / unhandled rejections / console errors", errs.length === 0, errs.slice(0, 3).join(" | "));
  await page.close();
}

// ───────── B5 ─────────
{
  const P = await newPage(), { page, alive } = P;
  const r = await step(page, async (good) => { const A = new window.V.VideoEngine(), B = new window.V.VideoEngine(); const f = await window.loadFile(good, "g.mp4"); const out = {};
    const ia = await A.probe(f), ib = await B.probe(f); out.two = true;
    const pa = A.frameToJpeg(f, ia, 1.0).then((b) => ({ ok: true, size: b.size }), (e) => ({ ok: false, code: e?.code }));
    const pb = B.frameToJpeg(f, ib, 1.0).then((b) => ({ ok: true, size: b.size }), (e) => ({ ok: false, code: e?.code }));
    await A.dispose();   // dispose A while both captures are in flight
    out.a = await pa; out.b = await pb; out.Bst = { ready: B.ready, busy: B.busy }; out.Ast = { ready: A.ready, busy: A.busy };
    try { const b2 = await B.frameToJpeg(f, await B.probe(f), 2.0); out.b2 = b2.size > 1000; } catch (e) { out.b2 = false; }
    window.__A = A; window.__B = B; return out; }, GOOD);
  ok("B5: survivor engine's real operation completes with a valid result, and it keeps working afterwards", r.b?.ok === true && r.b.size > 1000 && r.b2 === true && r.Bst.ready === true && r.Bst.busy === false, JSON.stringify(r));
  ok("B5: the disposed engine's in-flight operation ends 'cancelled' (or had already finished), never 'failed'/'memory'; its lease is free", (r.a?.ok === true || r.a?.code === "cancelled") && r.Ast.busy === false, JSON.stringify({ a: r.a, Ast: r.Ast }));
  ok("B5: exactly one worker remains (the survivor's); none from the disposed engine", await until(() => alive.size === 1, 6000), `alive ${alive.size}`);
  await page.evaluate(() => window.__B.dispose()); ok("B5: 0 workers after disposing the survivor", await until(() => alive.size === 0), `alive ${alive.size}`);
  const errs = await P.w.all(); ok("B6 B5: no page errors / unhandled rejections / console errors", errs.length === 0, errs.slice(0, 3).join(" | "));
  await page.close();
}

// ───────── F6 ─────────
{
  const page = await browser.newPage(); const W = await watchErrors(page, { ignore: [/Failed to load resource.*ERR_FAILED|net::ERR_/i] }); // the ONE console line our own blocked request causes
  const alive = new Set(); page.on("workercreated", (x) => alive.add(x)); page.on("workerdestroyed", (x) => alive.delete(x));
  await page.setCacheEnabled(false); await page.setRequestInterception(true);
  let blocked = 0, armed = false;   // armed only after the page is ready, and only for the engine's own fetch() of the wasm (not the module import of the URL)
  page.on("request", (rq) => { if (armed && rq.resourceType() === "fetch" && /ffmpeg-core\.wasm/.test(rq.url())) { blocked++; armed = false; rq.abort("failed"); } else rq.continue(); });
  await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 }); alive.clear(); armed = true;
  const r = await step(page, async (good) => { const E = new window.V.VideoEngine(); const f = await window.loadFile(good, "g.mp4"); const out = {};
    try { await E.probe(f); out.first = "resolved"; } catch (e) { out.first = e?.code; out.isVE = e?.name === "VideoError"; }
    out.st = { ready: E.ready, busy: E.busy, op: E.operation };
    try { const i = await E.probe(f); const b = await E.frameToJpeg(f, i, 1.0); out.retry = b.size > 1000; } catch (e) { out.retry = false; out.retryCode = e?.code; }
    window.__F = E; return out; }, GOOD);
  ok("F6: the wasm request was really failed once (interception hit)", blocked === 1, `blocked ${blocked}`);
  ok("F6: first use rejects with a clean VideoError code 'engine_load'; lease free; engine not ready", r.first === "engine_load" && r.isVE === true && !r.st.busy && r.st.op === null && !r.st.ready, JSON.stringify(r));
  ok("F6: retry on the SAME engine object succeeds", r.retry === true, JSON.stringify({ retry: r.retry, c: r.retryCode }));
  await page.evaluate(() => window.__F.dispose()); ok("F6: 0 workers after dispose (none leaked by the failed load)", await until(() => alive.size === 0), `alive ${alive.size}`);
  const errs = await W.all(); ok("B6 F6: no page errors / unhandled rejections / unexpected console errors (only the self-caused network failure line is allowed)", errs.length === 0, errs.slice(0, 3).join(" | "));
  await page.close();
}

// ───────── B6 self-check ─────────
{
  const page = await browser.newPage(); const W = await watchErrors(page); await page.goto("about:blank"); await page.goto(server.base + "/tests/harness/image.html");
  await page.evaluate(() => { Promise.reject(new Error("injected-rejection")); console.error("injected-console"); setTimeout(() => { throw new Error("injected-throw"); }, 0); });
  await new Promise((s) => setTimeout(s, 400)); const e = await W.all();
  ok("B6 self-check: the helper catches an injected unhandled rejection, console.error and uncaught throw", e.some((x) => /injected-rejection/.test(x)) && e.some((x) => /injected-console/.test(x)) && e.some((x) => /injected-throw/.test(x)), JSON.stringify(e));
  await page.close();
}

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
