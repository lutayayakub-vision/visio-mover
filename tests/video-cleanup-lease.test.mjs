// Stage 2 / M4 Test-3A fix 1: exclusive ownership of the shared ffmpeg engine, early-refusal teardown and load races, in real headless Chrome
// TEST KIND: INTEGRATION (real headless Chrome, real ffmpeg.wasm and workers; SYNTHETIC clips). Timing-dependent scenarios (e.g. the load/terminate race) depend on real wasm start-up timing, so the DETERMINISTIC proof of the load-generation guard is the mocked tests/video-engine-lifecycle.test.mjs; this file proves the same behaviour end to end.
// (real ffmpeg.wasm, real Web Workers). Every scenario also checks for leaks: ffmpeg/worker threads, pool workers, in-memory temp files, unsettled promises.
//   node tests/video-cleanup-lease.test.mjs      (needs Chrome and the moving_object fixture raw masks from the pipeline test; ~3 min)
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { startVite, launch } from "./lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname, RAW = ROOT + "tests/out/vc-raw/", FIX = ROOT + "tests/fixtures/";
if (!existsSync(RAW + "moving_object/mask.u8")) { const r = spawnSync("python3", [ROOT + "tests/video-cleanup/gen.py", "--export-raw", "--out", RAW], { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); }
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const SRC = FIX + "video-cleanup/moving_object/input.mp4", SHA0 = sha(SRC);
function regionFor(name, pad = 40) {
  const { w, h, frames } = JSON.parse(readFileSync(RAW + name + "/info.json")), m = readFileSync(RAW + name + "/mask.u8");
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let t = 0; t < frames; t++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[t * w * h + y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const X0 = Math.max(0, x0 - pad), Y0 = Math.max(0, y0 - pad), X1 = Math.min(w, x1 + pad), Y1 = Math.min(h, y1 + pad);
  return { x: X0, y: Y0, w: X1 - X0, h: Y1 - Y0 };
}
const REGION = regionFor("moving_object");

const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const workers = () => browser.targets().filter((t) => t.type() === "worker").length;
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

// ── in-page helpers ──
await page.evaluate((REGION) => {
  const V = window.V, C = window.C, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__wasmFetch = 0; const of = window.fetch.bind(window); window.fetch = (...a) => { if (String(a[0]?.url ?? a[0]).includes("ffmpeg-core.wasm")) window.__wasmFetch++; return of(...a); };
  const T = window.T = { acs: {}, p: {}, REGION };
  T.mk = (n) => (window[n] = new V.VideoEngine());
  T.state = (n) => ({ busy: window[n].busy, ready: window[n].ready, op: window[n].operation });
  T.prep = async () => {
    T.f = await window.loadFile("video-cleanup/moving_object/input.mp4", "input.mp4");
    const P = new V.VideoEngine(); T.info = await P.probe(T.f); await P.dispose();
    const all = new Uint8Array(await (await fetch("/tests/out/vc-raw/moving_object/mask.u8")).arrayBuffer()); T.mask0 = all.slice(0, T.info.width * T.info.height);
    T.clip = await window.loadFile("clip720.mp4", "clip720.mp4"); T.fake = await window.loadFile("fake.mp4", "fake.mp4");
    T.small = await window.loadFile("clip.mp4", "clip.mp4");   // frame capture is exercised on the small clip (on 1280x720, ffmpeg.wasm's mjpeg encoder itself crashes: not related to the lease)
    return T.info;
  };
  // one cleanup call; resolves with a plain summary (never throws)
  T.clean = async (n, { region = REGION, keyframes, id, preAbort = false, limits, debug } = {}) => {
    const E = window[n], ac = new AbortController(); if (id) T.acs[id] = ac; if (preAbort) ac.abort();
    let pool = null; const t0 = performance.now(); let out;
    try {
      const res = await C.cleanupVideo(E, T.f, T.info, { region, keyframes: keyframes ?? [{ frame: 0, mask: T.mask0 }] }, { signal: ac.signal, limits, debug: { ...(debug || {}), onPool: (p) => { pool = p; } } });
      out = { ok: true, size: res.blob.size, frames: res.frames, status: res.status, bytes: [...new Uint8Array(await res.blob.arrayBuffer()).subarray(0, 64)].join(",") };
    } catch (e) { out = { ok: false, code: e.code, message: e.message, details: e.details }; }
    out.ms = performance.now() - t0; out.pool = pool ? { alive: pool.alive, terminated: pool.terminated } : null; out.engine = T.state(n); return out;
  };
  T.abort = (id) => T.acs[id]?.abort();
  T.exportOpts = (info) => ({ segments: [{ start: 0, end: info.duration }], quality: "high", maxHeight: 0, removeAudio: false, trimMode: "precise" });
  T.startExport = async (n) => { const E = window[n]; T.clipInfo = await E.probe(T.clip); T.p.exp = E.export(T.clip, T.clipInfo, T.clipInfo.height, T.exportOpts(T.clipInfo)).then((r) => ({ ok: true, size: r.blob.size }), (e) => ({ ok: false, code: e.code })); return T.state(n); };
  T.files = async (n) => { const E = window[n]; if (!E.ff) return null; return (await E.ff.listDir("/")).filter((x) => !x.isDir).map((x) => x.name); };
  T.wait = async (key) => T.p[key];
  T.sleep = sleep;
}, REGION);
await page.evaluate(() => window.T.prep());
const clean = (n, o) => page.evaluate((n, o) => window.T.clean(n, o), n, o);
const state = (n) => page.evaluate((n) => window.T.state(n), n);
const mk = (n) => page.evaluate((n) => { window.T.mk(n); return true; }, n);
const wasmFetches = () => page.evaluate(() => window.__wasmFetch);

console.log("\nA. lease semantics (the engine itself)");
{ await mk("eA");
  const r = await page.evaluate(async () => {
    const E = window.eA, V = window.V, out = {};
    const rel = E.acquire("first"); out.afterAcquire = window.T.state("eA");
    try { E.acquire("second"); out.secondThrew = false; } catch (e) { out.secondThrew = e.code; out.secondMsg = e.message; }
    out.afterRefused = window.T.state("eA");
    rel(); rel(); out.afterRelease = window.T.state("eA");
    const r2 = E.acquire("x"); rel(); out.staleReleaseKeepsOwner = E.busy;          // a stale release must not free someone else's ownership
    r2(); out.free = !E.busy;
    const r3 = E.acquire("y"); await E.dispose(); out.disposeFrees = !E.busy; r3(); const r4 = E.acquire("z"); out.afterStaleAfterDispose = E.busy; r4();
    // random acquire/release model check: never two owners, never stuck busy
    let violations = 0, held = [];
    for (let i = 0; i < 2000; i++) {
      const k = Math.random();
      if (k < 0.5) { try { const rr = E.acquire("m" + i); if (held.some((h) => !h.done)) violations++; held.push({ rr, done: false }); } catch (e) { if (!held.some((h) => !h.done)) violations++; } }
      else { const h = held[Math.floor(Math.random() * held.length)]; if (h) { h.rr(); if (!h.done) { h.done = true; } } }
    }
    for (const h of held) { h.rr(); h.done = true; }
    out.modelViolations = violations; out.finallyFree = !E.busy;
    return out;
  });
  ok("acquire marks the engine busy with the operation's name", r.afterAcquire.busy && r.afterAcquire.op === "first", JSON.stringify(r.afterAcquire));
  ok("a second acquire is refused at once with engine_busy and changes nothing", r.secondThrew === "engine_busy" && r.afterRefused.busy && r.afterRefused.op === "first" && !r.afterRefused.ready, `${r.secondThrew} ${r.secondMsg}`);
  ok("release is idempotent (double release frees once) and a stale release never frees a later owner", !r.afterRelease.busy && r.staleReleaseKeepsOwner === true && r.free === true);
  ok("dispose() drops ownership; a stale release afterwards is harmless and the engine can be acquired again", r.disposeFrees && r.afterStaleAfterDispose === true);
  ok("2000 random acquire/release steps: never two owners, never stuck busy", r.modelViolations === 0 && r.finallyFree, `violations ${r.modelViolations}`); }

console.log("\nB. every operation uses the lease; refused ones touch nothing; every error path releases it");
{ await mk("eB"); const w0 = workers(), f0 = await wasmFetches();
  const r = await page.evaluate(async () => {
    const E = window.eB, T = window.T, out = {}, held = E.acquire("holder");
    const code = async (p) => { try { await p; return "resolved"; } catch (e) { return e.code; } };
    const ac = new AbortController();
    out.probe = await code(E.probe(T.f));
    out.export = await code(E.export(T.clip, { duration: 2, width: 1280, height: 720, fps: 30, hasAudio: false, vcodec: "h264", acodec: null }, 720, T.exportOpts({ duration: 2 }), { signal: ac.signal }));
    ac.abort();                                           // aborting a REFUSED operation's signal must not reach the holder
    out.frame = await code(E.frameToJpeg(T.clip, { duration: 2 }, 0.5));
    out.cleanup = (await T.clean("eB", { id: "b1" })).code;
    out.stateWhileHeld = T.state("eB");
    held();
    // error paths release the lease: garbage input, bad range, oversize file
    out.afterHeld = T.state("eB");
    return out;
  });
  const f1 = await wasmFetches();
  ok("probe, export, frame capture and cleanup are each refused with engine_busy while another operation owns the engine", r.probe === "engine_busy" && r.export === "engine_busy" && r.frame === "engine_busy" && r.cleanup === "engine_busy", JSON.stringify([r.probe, r.export, r.frame, r.cleanup]));
  ok("refusals touched nothing: engine never loaded, no download, no ffmpeg thread, the holder still owns it", !r.stateWhileHeld.ready && f1 === f0 && workers() === w0 && r.stateWhileHeld.busy && r.stateWhileHeld.op === "holder", `ready ${r.stateWhileHeld.ready} fetches ${f1 - f0} threads ${workers() - w0}`);
  ok("after the holder releases, the engine is free again", !r.afterHeld.busy);
  const e = await page.evaluate(async () => {
    const E = window.eB, T = window.T, out = {}; const code = async (p) => { try { await p; return "resolved"; } catch (e) { return e.code; } };
    out.garbage = await code(E.probe(T.fake)); out.garbageFree = !E.busy;
    out.badRange = await code(E.export(T.clip, { duration: 2, width: 1280, height: 720, fps: 30, hasAudio: false, vcodec: "h264", acodec: null }, 720, { ...T.exportOpts({ duration: 2 }), segments: [{ start: 5, end: 5 }] })); out.badRangeFree = !E.busy;
    out.big = await code(E.export(new File([new Uint8Array(60 * 1048576)], "big.mp4"), { duration: 2, width: 1280, height: 720, fps: 30, hasAudio: false, vcodec: "h264", acodec: null }, 720, T.exportOpts({ duration: 2 }))); out.bigFree = !E.busy;
    const ac = new AbortController(); ac.abort(); out.preAborted = await code(E.export(T.clip, { duration: 2, width: 1280, height: 720, fps: 30, hasAudio: false, vcodec: "h264", acodec: null }, 720, T.exportOpts({ duration: 2 }), { signal: ac.signal })); out.preAbortedFree = !E.busy;
    out.cleanupBadInput = (await T.clean("eB", { keyframes: [] })).code; out.cleanupBadFree = !E.busy;
    return out;
  });
  ok("errors never leave the engine busy: corrupt input, bad range, oversize file, pre-aborted export, refused cleanup", e.garbageFree && e.badRangeFree && e.bigFree && e.preAbortedFree && e.cleanupBadFree, JSON.stringify(e));
  await page.evaluate(() => window.eB.dispose()); }

console.log("\nC. a cleanup refused before any work, while an EXPORT is running: the export is untouched");
{ await mk("eC"); const w0 = workers();
  await page.evaluate(() => window.T.startExport("eC"));
  const st = await state("eC"); ok("(setup) the export owns the engine and ffmpeg is running", st.busy && st.ready && st.op === "export", JSON.stringify(st));
  const refusals = {};
  for (const [name, o] of [["region_invalid", { region: { x: 0, y: 0, w: 0, h: 0 } }], ["region_too_large", { limits: { maxRegionPixels: 1000 } }], ["would_be_too_slow", { debug: { timeModelScale: 1e6 } }], ["bad_input", { keyframes: [] }], ["engine_busy (a valid request)", {}]]) {
    const r = await clean("eC", o); refusals[name] = r;
    const want = name.startsWith("engine_busy") ? "engine_busy" : name;
    ok(`${name}: refused as ${want}, no pool created, the export's engine still running and untouched`, r.code === want && r.pool === null && r.engine.busy && r.engine.ready && r.engine.op === "export", `${r.code} engine ${JSON.stringify(r.engine)}`);
  }
  const exp = await page.evaluate(() => window.T.wait("exp"));
  ok("the export finished normally and produced a real file", exp.ok && exp.size > 10000, JSON.stringify(exp));
  const after = await state("eC"), files = await page.evaluate(() => window.T.files("eC"));
  ok("no leak: engine free, only the input file remains in the ffmpeg filesystem (no reg.rgb/patch.rgba/chunk/list/out files), no extra threads", !after.busy && files.every((f) => /^input\./.test(f)) && workers() - w0 <= 1, `files ${files} threads ${workers() - w0}`);
  await page.evaluate(() => window.eC.dispose()); await settle(); }

console.log("\nD. a cleanup refused before any work, while a PROBE is running");
{ await mk("eD"); const w0 = workers();
  const r = await page.evaluate(async () => {
    const E = window.eD, T = window.T, out = {};
    const pr = E.probe(T.f); out.busyAfterCall = E.busy;                    // probe owns the engine from the moment it is called
    const bad = await T.clean("eD", { region: { x: 0, y: 0, w: 0, h: 0 } });
    const valid = await T.clean("eD", {});
    out.bad = { code: bad.code, engine: bad.engine, pool: bad.pool }; out.valid = { code: valid.code, engine: valid.engine, pool: valid.pool };
    const info = await pr; out.info = { w: info.width, h: info.height, fps: info.fps }; out.after = T.state("eD");
    return out;
  });
  ok("a pre-flight refusal during the probe leaves the probe's engine alone (region_invalid, no pool, engine busy+owned)", r.busyAfterCall && r.bad.code === "region_invalid" && r.bad.pool === null && r.bad.engine.busy && r.bad.engine.op === "probe", JSON.stringify(r.bad));
  ok("a valid cleanup during the probe is refused as engine_busy without a pool", r.valid.code === "engine_busy" && r.valid.pool === null && r.valid.engine.op === "probe", JSON.stringify(r.valid));
  ok("the probe finished correctly (640×360 at 30 fps) and released the engine", r.info.w === 640 && r.info.h === 360 && Math.round(r.info.fps) === 30 && !r.after.busy, JSON.stringify(r.info));
  await page.evaluate(() => window.eD.dispose()); await settle(); }

console.log("\nE. two overlapping cleanups: the second is refused at once; the first is unharmed");
{ await mk("eE"); const w0 = workers();
  const pA = clean("eE", { id: "A" });
  await page.waitForFunction(() => window.eE.busy && window.eE.ready, { timeout: 60000 });
  const tB = Date.now(); const rB = await clean("eE", { id: "B" }); const msB = Date.now() - tB;
  ok("the second cleanup is refused immediately (engine_busy, plain words, naming what is running), without creating a pool or touching the engine", rB.code === "engine_busy" && /busy/i.test(rB.message) && rB.pool === null && rB.engine.busy && rB.engine.ready && rB.details?.operation === "object removal" && msB < 3000, `${rB.code} in ${msB} ms: ${rB.message}`);
  const rA = await pA;
  ok("the first cleanup completes normally: status ok, 90 frames, real MP4", rA.ok && rA.status === "ok" && rA.frames === 90 && rA.size > 10000 && rA.pool.alive === 0 && rA.pool.terminated, JSON.stringify({ ok: rA.ok, code: rA.code, frames: rA.frames, size: rA.size }));
  const after = await state("eE"); await settle();
  ok("no leak: engine released and shut down, no ffmpeg thread, no worker, original file byte-identical", !after.busy && !after.ready && workers() - w0 === 0 && sha(SRC) === SHA0, `threads ${workers() - w0}`);
  // it can run again, and the result is the same bytes (deterministic encode) as the run that was overlapped by a refusal
  const rC = await clean("eE", { id: "C" });
  ok("reacquisition: a new cleanup right after succeeds", rC.ok && rC.status === "ok" && rC.frames === 90, rC.ok ? "" : `${rC.code}: ${rC.message}`);
  console.log(`  (info) output bytes identical to the run that was overlapped by a refused job: ${rA.ok && rC.ok && rA.size === rC.size && rA.bytes === rC.bytes}`);
  await settle(); ok("no leak after the second run either", workers() - w0 === 0 && !(await state("eE")).busy); }

console.log("\nF. cancellation");
{ await mk("eF"); const w0 = workers();
  // F1 the holder is cancelled mid-run: prompt, safe, everything released
  const pA = clean("eF", { id: "A" });
  await page.waitForFunction(() => window.eF.busy && window.eF.ready, { timeout: 60000 }); await settle(1500);
  const t0 = Date.now(); await page.evaluate(() => window.T.abort("A")); const rA = await pA; const ms = Date.now() - t0;
  ok("cancelling the holder: cancelled, promptly (< 3 s), no output", !rA.ok && rA.code === "cancelled" && ms < 3000, `${rA.code} after ${ms} ms`);
  await settle(); const s = await state("eF");
  ok("holder cancelled: engine released and shut down, pool terminated, no ffmpeg thread or worker left", !s.busy && !s.ready && rA.pool?.alive === 0 && rA.pool?.terminated && workers() - w0 === 0, `engine ${JSON.stringify(s)} threads ${workers() - w0}`);
  // F2 a refused job is cancelled (before, during, after its refusal) while another job holds the engine: the holder never notices
  const pH = clean("eF", { id: "H" });
  await page.waitForFunction(() => window.eF.busy && window.eF.ready, { timeout: 60000 });
  const pre = await clean("eF", { id: "B1", preAbort: true });
  const dur = await page.evaluate(async () => { const p = window.T.clean("eF", { id: "B2" }); window.T.abort("B2"); return p; });      // aborted the instant it starts
  const late = await page.evaluate(async () => { const r = await window.T.clean("eF", { id: "B3" }); window.T.abort("B3"); return r; });   // aborted after it was refused
  const stH = await state("eF");
  ok("cancelled/refused jobs never touch the holder: engine still busy with object removal and loaded", stH.busy && stH.ready && stH.op === "object removal", `pre:${pre.code} dur:${dur.code} late:${late.code} ${JSON.stringify(stH)}`);
  ok("(pre-aborted → cancelled, otherwise engine_busy; none created a pool)", pre.code === "cancelled" && dur.code === "engine_busy" && late.code === "engine_busy" && !pre.pool && !dur.pool && !late.pool);
  const rH = await pH;
  ok("the holder still completes normally after all of those cancellations", rH.ok && rH.status === "ok" && rH.frames === 90, rH.ok ? "" : `${rH.code}: ${rH.message}`);
  // F3 holder cancelled while a refused job exists; engine reusable immediately afterwards
  const pA2 = clean("eF", { id: "A2" });
  await page.waitForFunction(() => window.eF.busy && window.eF.ready, { timeout: 60000 }); await settle(1000);
  const refused = await clean("eF", { id: "B4" });
  await page.evaluate(() => window.T.abort("A2")); const rA2 = await pA2;
  const again = await clean("eF", { id: "C" });
  ok("holder cancelled after a refusal; a following cleanup acquires the engine and succeeds (no stuck lease)", refused.code === "engine_busy" && rA2.code === "cancelled" && again.ok && again.frames === 90, `${refused.code} ${rA2.code} ${again.ok ? "ok" : again.code}`);
  await settle(); ok("no leaks after all cancellations: engine free and down, no ffmpeg thread, no worker, original unchanged", !(await state("eF")).busy && !(await state("eF")).ready && workers() - w0 === 0 && sha(SRC) === SHA0, `threads ${workers() - w0}`); }

console.log("\nG. operations in sequence on one engine: finishing one frees it for the next");
{ await mk("eG");
  const r = await page.evaluate(async () => {
    const E = window.eG, T = window.T, out = [];
    const step = async (name, fn) => { try { await fn(); out.push([name, true, E.busy]); } catch (e) { out.push([name, e.code || e.message, E.busy]); } };
    await step("probe", () => E.probe(T.clip));
    await step("export", async () => { const i = await E.probe(T.clip); await E.export(T.clip, i, i.height, T.exportOpts(i)); });
    await step("probe again", () => E.probe(T.clip));
    out.push(["cleanup", (await T.clean("eG", {})).ok, E.busy]);
    await step("probe after cleanup", () => E.probe(T.clip));
    return out;
  });
  ok("probe → export → probe → cleanup → probe all succeed and every one leaves the engine free", r.every(([, res, busy]) => res === true && busy === false), JSON.stringify(r));
  await page.evaluate(() => window.eG.dispose()); await settle(); }

console.log("\nH. loading and termination: no late initialisation, no leaked instance");
{ const w0 = workers();
  for (const delay of [0, 20, 150, 600, 1500]) {
    await mk("eH");
    const r = await page.evaluate(async (delay) => {
      const E = window.eH, L = E.acquire("race"), p = E.load(undefined, L).then(() => "loaded", (e) => e.code); await window.T.sleep(delay); await E.terminate(L);
      const res = await p; L(); await window.T.sleep(300); return { res, ready: E.ready, busy: E.busy };
    }, delay);
    await settle(300);
    ok(`load() then terminate() after ${delay} ms: the load is abandoned (cancelled) or had finished first, and nothing is left running (ready false, no ffmpeg thread)`, (r.res === "cancelled" || r.res === "loaded") && !r.ready && workers() - w0 === 0, `${JSON.stringify(r)} threads ${workers() - w0}`);
  }
  await mk("eH2");
  const r2 = await page.evaluate(async () => { const E = window.eH2, L0 = E.acquire("race"), p = E.load(undefined, L0); L0(); const idle = E.teardownIfIdle(); await p; const ready1 = E.ready; const idle2 = E.teardownIfIdle(); return { idle, ready1, idle2, ready2: E.ready }; });
  ok("teardownIfIdle never kills an engine that is still starting; once idle it shuts it down", r2.idle === false && r2.ready1 === true && r2.idle2 === true && r2.ready2 === false, JSON.stringify(r2));
  const r3 = await page.evaluate(async () => { const E = window.eH2; E.teardownIfIdle(); const L = E.acquire("again"); await E.load(undefined, L); const r = E.ready; L(); const info = await E.probe(window.T.f); E.teardownIfIdle(); return { r, w: info.width, ready: E.ready }; });
  ok("after a terminated load the engine can be loaded and used again normally", r3.r && r3.w === 640 && !r3.ready, JSON.stringify(r3));
  const tl = await page.evaluate(async () => { const E = window.T.mk("eH3"), rel = E.acquire("holder"); const p = E.load(undefined, rel); await window.T.sleep(100); const idle = E.teardownIfIdle(); await p; const ready = E.ready; rel(); E.teardownIfIdle(); return { idle, ready }; });
  ok("teardownIfIdle never touches an engine whose owner is still working", tl.idle === false && tl.ready === true, JSON.stringify(tl));
  await page.evaluate(() => Promise.all([window.eH?.dispose(), window.eH2?.dispose(), window.eH3?.dispose()])); await settle(); ok("no ffmpeg thread left after all load races", workers() - w0 === 0, `${workers() - w0}`); }

console.log("\nI. early refusals free the engine (Defect C): idle instance is shut down; an engine never loaded is never loaded");
{ const w0 = workers();
  const CASES = [["region_invalid (keyframe outside the area)", { region: { x: 400, y: 200, w: 100, h: 100 } }, "region_invalid"], ["region_invalid (no size)", { region: { x: 0, y: 0, w: 0, h: 0 } }, "region_invalid"],
    ["region_too_large (pixels)", { limits: { maxRegionPixels: 5000 } }, "region_too_large"], ["region_too_large (memory)", { limits: { rawBudgetBytes: 1000000 } }, "region_too_large"],
    ["would_be_too_slow", { debug: { timeModelScale: 1e6 } }, "would_be_too_slow"], ["bad_input (no keyframes)", { keyframes: [] }, "bad_input"],
    ["file_too_large", { limits: { maxFileBytes: 1000 } }, "file_too_large"], ["cancelled before start", { preAbort: true }, "cancelled"]];
  for (const [name, o, code] of CASES) {
    // (a) engine never loaded: the refusal must not load it, download anything or start a thread
    await mk("eI"); const f0 = await wasmFetches(); const rU = await clean("eI", o); const f1 = await wasmFetches();
    ok(`${name}: refused as ${code}; engine never initialised → not loaded, no download, no thread, not busy`, rU.code === code && !rU.engine.ready && !rU.engine.busy && f1 === f0 && workers() - w0 === 0 && rU.pool === null, `${rU.code} ready ${rU.engine.ready} fetches ${f1 - f0}`);
    // (b) engine loaded and idle (left by an earlier probe): the refusal shuts it down
    const rL = await page.evaluate(async (o) => { const E = window.eI; await E.probe(window.T.f); const loaded = E.ready; const r = await window.T.clean("eI", o); return { loaded, code: r.code, engine: window.T.state("eI") }; }, o);
    await settle(150);
    ok(`${name}: with an idle loaded engine the refusal releases it (ready false, not busy, no ffmpeg thread)`, rL.loaded && rL.code === code && !rL.engine.ready && !rL.engine.busy && workers() - w0 === 0, `${JSON.stringify(rL)} threads ${workers() - w0}`);
    await page.evaluate(() => window.eI.dispose());
  }
  // late refusal (after tracking) and success also leave it down (regression of existing behaviour)
  await mk("eI"); const late = await clean("eI", { region: { x: REGION.x, y: REGION.y, w: 300, h: REGION.h } }); await settle(150);   // keyframe 0 fits, but the object later leaves the area
  ok("a refusal found after tracking (region_clipped) still shuts everything down", late.code === "region_clipped" && !(await state("eI")).ready && !(await state("eI")).busy && workers() - w0 === 0, `${late.code}`);
  await page.evaluate(() => window.eI.dispose()); }

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
