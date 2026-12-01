// Test 3B follow-up F6b (engine): the ffmpeg WORKER SCRIPT fails to load. KIND OF EVIDENCE: REAL headless Chrome, real VideoEngine, real @ffmpeg/ffmpeg 0.12.15, real wasm. Nothing mocked.
// Worker evidence has two independent signals: (1) puppeteer workercreated/workerdestroyed (outside the page), (2) an OBSERVER-ONLY wrapper of window.Worker counting new Worker vs terminate() (a worker whose script never
// loads may never emit workercreated, so (2) carries the orphan proof for that case).
// PRE-REGISTERED PASS/FAIL (approved spec):
//   F6b-1 worker script request fails at once: probe rejects VideoError 'engine_load' with the approved message at the product's 30 s load deadline (observed between 29 s and 40 s; the test window is 45 s); lease free; ready false; 0 live workers by BOTH signals; recovery capture of a good fixture succeeds (valid JPEG); 0 unhandled rejections/page errors (only the self-caused network console line allowed).
//   F6b-2 (control) worker script loads, ffmpeg-core.js fails: same criteria as F6b-1. Must pass today.
//   F6b-3 (report only) worker script request held forever: record whether probe settles, whether the lease stays held, whether dispose frees it, and how the recovery behaves. No pass/fail on the hang itself.
//   node tests/video-f6b-engine.test.mjs [only]    only = f1|f2|f3
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { startVite, launch } from "./lib.mjs";
import { watchErrors } from "./errwatch.mjs";
const ROOT = new URL("..", import.meta.url).pathname, GOOD = "../out/vc-clearance/edge_left_6.mp4", ONLY = process.argv[2] || "all";
if (!existsSync(ROOT + "tests/out/vc-clearance/edge_left_6.mp4")) { const r = spawnSync("python3", ["-I", ROOT + "tests/video-cleanup/gen_clearance.py", ROOT + "tests/out/vc-clearance/", "edge_left_6"], { encoding: "utf8", maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(r.stderr); }
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const note = (s) => console.log("INFO " + s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(50); } return cond(); };
const server = await startVite(); const browser = await launch();
const MSG = "The video processing engine could not start. Please check your connection and try again.";
const WORKER_RE = /\/(node_modules\/)?(\.vite\/deps\/)?(@ffmpeg_ffmpeg|ffmpeg\/dist\/esm\/)?worker[^/]*\.js|\/assets\/worker-[^/]*\.js/, CORE_RE = /ffmpeg-core[^/]*\.js(\?|$)/;

async function scenario(id, mode) {
  const page = await browser.newPage(); const W = await watchErrors(page, { ignore: [/Failed to load resource|net::ERR_/i] });
  const alive = new Set(); page.on("workercreated", (x) => alive.add(x)); page.on("workerdestroyed", (x) => alive.delete(x));
  await page.evaluateOnNewDocument(() => { const O = window.Worker; window.__wk = { created: 0, terminated: 0, live: new Set() };
    window.Worker = function (...a) { const w = new O(...a); window.__wk.created++; window.__wk.live.add(w); const t = w.terminate.bind(w); w.terminate = () => { if (window.__wk.live.delete(w)) window.__wk.terminated++; return t(); }; return w; }; window.Worker.prototype = O.prototype; });
  await page.setCacheEnabled(false); await page.setRequestInterception(true);
  let armed = false; const hits = [], seen = [], held = [];
  page.on("request", (rq) => { const u = rq.url(); if (armed) seen.push(`${rq.resourceType()} ${u.replace(server.base, "").slice(0, 90)}`);
    const isW = WORKER_RE.test(u) && !CORE_RE.test(u), isC = CORE_RE.test(u);
    if (armed && mode === "worker-fail" && isW) { hits.push(u); rq.abort("failed"); }
    else if (armed && mode === "core-fail" && isC) { hits.push(u); rq.abort("failed"); }
    else if (armed && mode === "worker-hold" && isW) { hits.push(u); held.push(rq); /* never answered */ }
    else rq.continue(); });
  await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 }); alive.clear(); await page.evaluate(() => { window.__wk.created = 0; window.__wk.terminated = 0; window.__wk.live.clear(); });
  // warm: make sure the wasm is cached by a first load on another engine WITHOUT interception effect (armed false), then arm
  await page.evaluate(async (g) => { const e = new window.V.VideoEngine(); const f = await window.loadFile(g, "g.mp4"); await e.probe(f); await e.dispose(); window.__f = f; }, GOOD);
  await until(() => alive.size === 0); alive.clear(); await page.evaluate(() => { window.__wk.created = 0; window.__wk.terminated = 0; window.__wk.live.clear(); });
  armed = true;
  const OBS = id === "f3" ? 10000 : 45000;   // the product deadline is 30 s; the observation window must be longer than it
  const r = await Promise.race([page.evaluate(async () => { const E = new window.V.VideoEngine(); window.__E = E; const t0 = performance.now(); let first; window.__done = false;
      const p = E.probe(window.__f).then(() => ({ out: "resolved" }), (e) => ({ out: "rejected", code: e?.code ?? null, isVE: e?.name === "VideoError", msg: String(e?.message).slice(0, 140) })); window.__p = p.then((x) => { window.__done = true; window.__res = x; return x; });
      return { started: true }; }), sleep(5000).then(() => ({ STEP_TIMEOUT: true }))]);
  const t0 = Date.now(); let settled = false; while (Date.now() - t0 < OBS) { settled = await page.evaluate(() => window.__done === true); if (settled) break; await sleep(200); }
  const waited = Date.now() - t0;
  const state = await page.evaluate(() => { const E = window.__E; return { res: window.__res ?? null, done: window.__done, ready: E.ready, busy: E.busy, op: E.operation, wk: { created: window.__wk.created, terminated: window.__wk.terminated, live: window.__wk.live.size } }; });
  return { page, W, alive, hits, seen, state, settled, waited, held, r };
}
const recover = async (S) => { armed_off(S); const o = await S.page.evaluate(async () => { try { const E = window.__E; const i = await E.probe(window.__f); const b = await E.frameToJpeg(window.__f, i, 1.0); const u = new Uint8Array(await b.arrayBuffer()); return { ok: b.size > 1000 && u[0] === 0xff && u[1] === 0xd8 }; } catch (e) { return { ok: false, code: e?.code ?? null, msg: String(e?.message).slice(0, 100) }; } }); return o; };
const armed_off = async (S) => { S.page.removeAllListeners("request"); S.page.on("request", (rq) => rq.continue()); };

for (const [id, mode, label] of [["f1", "worker-fail", "F6b-1 worker script request fails"], ["f2", "core-fail", "F6b-2 (control) ffmpeg-core.js fails"]]) {
  if (ONLY !== "all" && ONLY !== id) continue;
  const S = await scenario(id, mode); const st = S.state;
  ok(`${label}: the interception really hit the intended request`, S.hits.length > 0, `hits ${S.hits.length}: ${S.hits[0] ?? "none"}${S.hits.length ? "" : " | seen: " + S.seen.slice(0, 8).join(" ; ")}`);
  ok(`${label}: probe rejects with VideoError 'engine_load' and the approved message`, S.settled && st.res?.out === "rejected" && st.res.code === "engine_load" && st.res.isVE && st.res.msg === MSG, `settled=${S.settled} after ${S.waited} ms: ${JSON.stringify(st.res)}`);
  if (id === "f1") ok(`${label}: the error arrives at the 30 s deadline (29 s..40 s), not earlier and not hung`, S.waited >= 29000 && S.waited <= 40000, `${S.waited} ms`);
  ok(`${label}: lease free, engine not ready`, st.busy === false && st.op === null && st.ready === false, JSON.stringify({ busy: st.busy, op: st.op, ready: st.ready }));
  await sleep(500);
  ok(`${label}: 0 live workers by both signals (outside: ${S.alive.size}; in-page wrapper: created ${st.wk.created}, terminated ${st.wk.terminated}, live ${st.wk.live})`, S.alive.size === 0 && st.wk.live === 0);
  if (!st.busy) { const rec = await recover(S); ok(`${label}: after the failure a known-good capture succeeds on the same engine (valid JPEG)`, rec.ok === true, JSON.stringify(rec)); }
  else note(`${label}: recovery not attempted (lease still held)`);
  await S.page.evaluate(() => window.__E.dispose()).catch(() => {}); await until(() => S.alive.size === 0);
  const errs = await S.W.all(); ok(`${label}: B6 no page errors / unhandled rejections / unexpected console errors`, errs.length === 0, errs.slice(0, 3).join(" | "));
  await S.page.close();
}
if (ONLY === "all" || ONLY === "f3b") {   // F6b-3b: the held worker script is NOT cancelled by anyone: the 30 s deadline must end it by itself
  const S = await scenario("f3b", "worker-hold"); const st = S.state;
  ok("F6b-3b: a worker script that never answers ends by itself at the 30 s deadline with 'engine_load' + approved message", S.settled && st.res?.code === "engine_load" && st.res.msg === MSG && S.waited >= 29000 && S.waited <= 40000, `settled=${S.settled} after ${S.waited} ms ${JSON.stringify(st.res)}`);
  ok("F6b-3b: lease free, engine not ready, the worker the engine created was terminated (in-page wrapper live 0)", st.busy === false && st.op === null && st.ready === false && st.wk.live === 0, JSON.stringify(st));
  for (const x of S.held) { try { x.abort("failed"); } catch {} }
  S.page.removeAllListeners("request"); S.page.on("request", (rq) => rq.continue());
  const rec = await S.page.evaluate(async () => { try { const E = window.__E; const i = await E.probe(window.__f); const b = await E.frameToJpeg(window.__f, i, 1.0); return { ok: b.size > 1000 }; } catch (e) { return { ok: false, code: e?.code ?? null }; } });
  ok("F6b-3b: recovery on the same engine object succeeds", rec.ok === true, JSON.stringify(rec));
  const errs = await S.W.all(); ok("F6b-3b: B6 no page errors / unhandled rejections", errs.length === 0, errs.slice(0, 3).join(" | "));
  await S.page.evaluate(() => window.__E.dispose()).catch(() => {}); await S.page.close();
}
if (ONLY === "all" || ONLY === "f3") {
  const S = await scenario("f3", "worker-hold"); const st = S.state;
  note(`F6b-3 (report only) intercepted+held worker-script requests: ${S.hits.length}`);
  note(`F6b-3 after ${S.waited} ms of waiting: probe settled=${S.settled} result=${JSON.stringify(st.res)}; engine busy=${st.busy} op=${st.op} ready=${st.ready}; workers created ${st.wk.created} terminated ${st.wk.terminated} live ${st.wk.live}; outside alive ${S.alive.size}`);
  // is the lease held? a second operation must be refused immediately if so
  const second = await S.page.evaluate(async () => { try { await window.__E.probe(window.__f); return "resolved"; } catch (e) { return e?.code ?? String(e?.message).slice(0, 60); } });
  note(`F6b-3 a second operation while the first is stuck: ${second}`);
  const t1 = Date.now(); await S.page.evaluate(() => { window.__E.dispose(); }); await until(() => false, 1500);
  const after = await S.page.evaluate(() => ({ done: window.__done, res: window.__res ?? null, busy: window.__E.busy, op: window.__E.operation, live: window.__wk.live.size }));
  note(`F6b-3 1.5 s after dispose(): ${JSON.stringify(after)} (the stuck probe ${after.done ? "settled with " + after.res?.code : "is STILL pending"})`);
  ok("F6b-3 (mandatory since the fix): before the deadline the stuck start holds the lease (second operation refused) and dispose() ends it as 'cancelled' with lease free and 0 live workers", st.busy === true && second === "engine_busy" && after.done === true && after.res?.code === "cancelled" && after.busy === false && after.op === null && after.live === 0, JSON.stringify({ busyBefore: st.busy, second, after }));
  for (const x of S.held) { try { x.abort("failed"); } catch {} }
  S.page.removeAllListeners("request"); S.page.on("request", (rq) => rq.continue());
  const rec = await S.page.evaluate(async () => { try { const E = window.__E; const i = await E.probe(window.__f); const b = await E.frameToJpeg(window.__f, i, 1.0); return { ok: b.size > 1000 }; } catch (e) { return { ok: false, code: e?.code ?? null }; } });
  ok("F6b-3: recovery on the same engine object after dispose succeeds", rec.ok === true, JSON.stringify(rec));
  { const errs = await S.W.all(); ok("F6b-3: B6 no page errors / unhandled rejections", errs.length === 0, errs.slice(0, 3).join(" | ")); }
  await S.page.evaluate(() => window.__E.dispose()).catch(() => {}); await S.page.close();
}
console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
