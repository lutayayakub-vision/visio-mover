// F6b production fix (bounded engine load): deterministic checks of the load deadline. KIND: MOCKED UNIT TESTS. The real VideoEngine runs; ffmpeg is a controllable FAKE through the constructor seam (loadTimeoutMs is
// a test seam too; production uses 30 s). They prove the engine's bookkeeping (timer lifecycle, who is terminated, who may be affected). The REAL-browser proof that a worker script that never loads is reported and recovered
// from is tests/video-f6b-engine.test.mjs and tests/video-f6b-ui.test.mjs (real worker, real 30 s deadline).
//   T1 timeout -> controlled VideoError 'engine_load' with the approved message; the failed instance is terminated; lease released; engine not ready
//   T2 recovery on the SAME engine object uses a FRESH instance (new fake); it is not terminated; operation succeeds
//   T3 a LATE completion or LATE rejection of the timed-out load changes nothing and is never an unhandled rejection
//   T4 timer lifecycle: every deadline timer is cleared or fired on every path (success, load rejection, timeout, dispose during load); none is left pending
//   T5 a LATE timeout / late completion of an evicted load cannot affect a NEWER owner (its instance, ready state, lease, operation name)
//   T6 dispose() during load: the starter ends 'cancelled' at once, the timer is cleared
//   node tests/video-engine-loadtimeout.test.mjs
import { startVite, launch } from "./lib.mjs";
const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const MSG = "The video processing engine could not start. Please check your connection and try again.";
const r = await page.evaluate(async () => {
  const V = window.V, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
  const unhandled = []; window.addEventListener("unhandledrejection", (e) => unhandled.push(String(e.reason?.message ?? e.reason)));
  // timer accounting: only deadline timers (their delay is one of the marked values)
  const MARK = new Set([7777, 40, 300]); const open = new Map(); const sT = window.setTimeout, cT = window.clearTimeout;
  window.setTimeout = (fn, ms, ...a) => { if (!MARK.has(ms)) return sT(fn, ms, ...a); let id; id = sT(() => { open.delete(id); fn(...a); }, ms); open.set(id, ms); return id; };
  window.clearTimeout = (id) => { open.delete(id); return cT(id); };
  const FILE = () => new File([new Uint8Array(16)], "clip.mp4"), INFO = { duration: 10, width: 640, height: 360, fps: 30, hasAudio: true, vcodec: "h264", acodec: "aac" };
  // fake ffmpeg: behaviour of load() per instance: "ok" | "hang" | "fail"; keepLoad = terminate() does NOT settle a pending load (the worst case: a dead worker that never answers)
  const mk = (loadTimeoutMs, plan) => { const fakes = []; const E = new V.VideoEngine({ loadTimeoutMs, prefetch: async () => {}, createFF: () => {
      const n = fakes.length, mode = plan[n] ?? "ok";
      const f = { n, mode, loaded: false, terminated: 0, loadRes: null, loadRej: null, on() {}, keepLoad: mode === "hang-keep",
        load() { return new Promise((res, rej) => { f.loadRes = () => { f.loaded = true; res(true); }; f.loadRej = (e) => rej(e); if (mode === "ok") { f.loaded = true; res(true); } else if (mode === "fail") rej(new Error("boom")); }); },
        terminate() { f.terminated++; f.loaded = false; if (!f.keepLoad) f.loadRej?.(new Error("terminated")); },
        async exec() { return 0; }, async readFile() { return new Uint8Array(8); }, async writeFile() {}, async deleteFile() {} };
      fakes.push(f); return f; } }); return { E, fakes }; };
  const err = async (p) => { try { await p; return null; } catch (e) { return e; } };

  // T1 + T2
  { const { E, fakes } = mk(40, ["hang"]); const t0 = performance.now(); const e = await err(E.frameToJpeg(FILE(), INFO, 1)); const ms = performance.now() - t0;
    out.t1 = { code: e?.code, name: e?.name, msg: e?.message, ms: Math.round(ms), term: fakes[0].terminated, ready: E.ready, busy: E.busy, op: E.operation, made: fakes.length, open: open.size };
    const b = await E.frameToJpeg(FILE(), INFO, 1);
    out.t2 = { size: b.size, made: fakes.length, oldTerm: fakes[0].terminated, newTerm: fakes[1].terminated, ready: E.ready, busy: E.busy, open: open.size }; }
  // T3: late completion / late rejection of the timed-out load (terminate does not settle it: keepLoad)
  { const { E, fakes } = mk(40, ["hang-keep"]); const e = await err(E.frameToJpeg(FILE(), INFO, 1));
    const before = { ready: E.ready, busy: E.busy, op: E.operation, term: fakes[0].terminated };
    fakes[0].loadRes(); await sleep(30); const afterLateOk = { ready: E.ready, busy: E.busy, op: E.operation, term: fakes[0].terminated };
    fakes[0].loadRej(new Error("late")); await sleep(30);
    out.t3 = { code: e?.code, before, afterLateOk, ready: E.ready, busy: E.busy, unhandled: unhandled.length }; }
  // T4: timer lifecycle on every path; deadline 7777 so nothing can fire during the test
  { const paths = {};
    { const { E } = mk(7777, ["ok"]); await E.frameToJpeg(FILE(), INFO, 1); paths.success = open.size; }
    { const { E } = mk(7777, ["fail"]); await err(E.frameToJpeg(FILE(), INFO, 1)); paths.rejected = open.size; }
    { const { E } = mk(7777, ["hang"]); const p = err(E.frameToJpeg(FILE(), INFO, 1)); await sleep(20); await E.dispose(); const e = await p; paths.dispose = open.size; paths.disposeCode = e?.code; }
    { const { E } = mk(40, ["hang"]); await err(E.frameToJpeg(FILE(), INFO, 1)); paths.timeout = open.size; }
    out.t4 = paths; }
  // T5: a stuck load of owner A (terminate does not settle it), dispose, newer owner B starts and holds the engine; then A's deadline fires and A's fake completes late
  { const { E, fakes } = mk(300, ["hang-keep", "ok"]); const pa = err(E.frameToJpeg(FILE(), INFO, 1)); await sleep(20); await E.dispose();
    const B = E.acquire("B-op"); await E.load(undefined, B); const bFake = fakes[1];
    const snap = () => ({ ready: E.ready, busy: E.busy, op: E.operation, bTerm: bFake.terminated, made: fakes.length });
    const before = snap(); const ea = await pa; /* resolves when A's own deadline fires (~300 ms) */ fakes[0].loadRes(); fakes[0].loadRej(new Error("late")); await sleep(50);
    out.t5 = { aCode: ea?.code, before, after: snap(), unhandled: unhandled.length, open: open.size }; E.release?.(B); }
  // T6: dispose during a load whose terminate settles it: the starter ends cancelled at once and the deadline is cleared
  { const { E } = mk(7777, ["hang"]); const t0 = performance.now(); const p = err(E.frameToJpeg(FILE(), INFO, 1)); await sleep(20); await E.dispose(); const e = await p;
    out.t6 = { code: e?.code, ms: Math.round(performance.now() - t0), open: open.size, busy: E.busy }; }
  out.unhandled = unhandled.slice(); return out;
});
const t = r;
ok("T1 timeout: a controlled VideoError 'engine_load' with the approved message", t.t1.code === "engine_load" && t.t1.name === "VideoError" && t.t1.msg === MSG, JSON.stringify(t.t1));
ok("T1 the failed instance was terminated once; engine not ready; lease released; no operation; exactly one instance made", t.t1.term === 1 && !t.t1.ready && !t.t1.busy && t.t1.op === null && t.t1.made === 1 && t.t1.open === 0);
ok("T1 the error arrives at the deadline (not before, not hung)", t.t1.ms >= 35 && t.t1.ms < 1500, `${t.t1.ms} ms for a 40 ms deadline`);
ok("T2 recovery on the SAME engine object: a fresh instance (2nd fake) succeeds; the old one stays terminated exactly once; the new one is not terminated", t.t2.size > 0 && t.t2.made === 2 && t.t2.oldTerm === 1 && t.t2.newTerm === 0 && t.t2.ready && !t.t2.busy && t.t2.open === 0, JSON.stringify(t.t2));
ok("T3 a late completion and a late rejection of the timed-out load change nothing (engine stays down, lease free, no extra terminate) and nothing is unhandled", t.t3.code === "engine_load" && JSON.stringify(t.t3.before) === JSON.stringify(t.t3.afterLateOk) && !t.t3.ready && !t.t3.busy && t.t3.unhandled === 0, JSON.stringify(t.t3));
ok("T4 timer cleared or fired on every path: success, load rejection, dispose during load, timeout (none left pending)", t.t4.success === 0 && t.t4.rejected === 0 && t.t4.dispose === 0 && t.t4.timeout === 0 && t.t4.disposeCode === "cancelled", JSON.stringify(t.t4));
ok("T5 a late deadline/completion of an evicted load does not touch the newer owner: A ends 'cancelled'; B stays ready, busy as 'B-op', its instance not terminated, nothing newly created", t.t5.aCode === "cancelled" && JSON.stringify(t.t5.before) === JSON.stringify(t.t5.after) && t.t5.after.ready && t.t5.after.busy && t.t5.after.op === "B-op" && t.t5.after.bTerm === 0 && t.t5.after.made === 2 && t.t5.unhandled === 0 && t.t5.open === 0, JSON.stringify(t.t5));
ok("T6 dispose during load: the starter ends 'cancelled' at once, the deadline timer is cleared, lease free", t.t6.code === "cancelled" && t.t6.ms < 1000 && t.t6.open === 0 && !t.t6.busy, JSON.stringify(t.t6));
ok("no unhandled rejection anywhere in the run", t.unhandled.length === 0, t.unhandled.join(" | "));
console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
