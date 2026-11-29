// Stage 2 / Test-3A remaining fix 2: ownership of the shared ffmpeg engine, deterministic.
// NOTE (corrective phase, Fix 2): load() and terminate() now need the current lease like every other call, so the in-flight-load races L1-L5/L10/L12 hold a lease around the same interleavings
//   (the interleavings and the assertions are unchanged); L9 now expects a dispose()-evicted lease to be refused as "cancelled" (was "failed"); L11 reaches its idle state by releasing a lease. New behaviour: tests/video-engine-recovery.test.mjs.
// KIND: MOCKED UNIT TESTS. A controllable fake FFmpeg (and a controllable download step) is injected through VideoEngine's constructor seam, so every interleaving of
// load / terminate / dispose / lease is forced by the test, not left to timing. They prove the engine's bookkeeping (generation guard, lease checks), NOT that real ffmpeg.wasm behaves that way:
// that is the real-browser integration test tests/video-cleanup-lease.test.mjs (section H and the concurrency sections).
//   node tests/video-engine-lifecycle.test.mjs      (~20 s; headless Chrome only to run the TypeScript module through vite)
import { startVite, launch } from "./lib.mjs";
const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };

await page.evaluate(() => {
  const V = window.V, tick = () => new Promise((r) => setTimeout(r, 0));
  const code = (p) => p.then(() => "resolved", (e) => e.code ?? e.name);
  // a fake FFmpeg whose load() the test finishes (or not) by hand; terminate() rejects a pending load exactly as the real worker kill does when `rejectOnTerminate`
  const mk = ({ rejectOnTerminate = false, deferPrefetch = false } = {}) => {
    const fakes = []; let prefetchGo = null;
    const E = new V.VideoEngine({
      prefetch: deferPrefetch ? () => new Promise((r) => { prefetchGo = r; }) : async () => {},
      createFF: () => {
        const f = { terminated: 0, loaded: false, execs: [], writes: [], reads: [], deletes: [], loadRes: null, loadRej: null,
          on() {}, load() { return new Promise((res, rej) => { f.loadRes = () => { f.loaded = true; res(true); }; f.loadRej = rej; }); },
          terminate() { f.terminated++; f.loaded = false; if (rejectOnTerminate) f.loadRej?.(new Error("terminated")); },
          async exec(a) { f.execs.push(a); return 0; }, async writeFile(n) { f.writes.push(n); }, async readFile(n) { f.reads.push(n); return new Uint8Array(4); }, async deleteFile(n) { f.deletes.push(n); } };
        fakes.push(f); return f;
      } });
    return { E, fakes, go: () => prefetchGo?.() };
  };
  const untilFake = async (fakes, n = 1) => { for (let i = 0; i < 200 && fakes.length < n; i++) await tick(); return fakes.length >= n; };
  const R = window.LC = {};
  // L1: load completes AFTER terminate (the worst case: the worker answers anyway)
  R.l1 = async () => { const { E, fakes } = mk(); const L = E.acquire("t"); const p = code(E.load(undefined, L)); await untilFake(fakes); await E.terminate(L); fakes[0].loadRes(); const res = await p; await tick(); return { res, ready: E.ready, term: fakes[0].terminated, n: fakes.length }; };
  // L2: terminate() rejects the pending load (real behaviour)
  R.l2 = async () => { const { E, fakes } = mk({ rejectOnTerminate: true }); const L = E.acquire("t"); const p = code(E.load(undefined, L)); await untilFake(fakes); await E.terminate(L); const res = await p; await tick(); return { res, ready: E.ready, term: fakes[0].terminated }; };
  // L3: terminate while still "downloading": no ffmpeg instance may be created afterwards
  R.l3 = async () => { const { E, fakes, go } = mk({ deferPrefetch: true }); const L = E.acquire("t"); const p = code(E.load(undefined, L)); await tick(); await E.terminate(L); go(); const res = await p; await tick(); return { res, ready: E.ready, made: fakes.length }; };
  // L4: two callers share one load; terminate; both are cancelled; a fresh load afterwards works and installs normally
  R.l4 = async () => { const { E, fakes } = mk(); const L = E.acquire("t"); const a = code(E.load(undefined, L)), b = code(E.load(undefined, L)); await untilFake(fakes); await E.terminate(L); fakes[0].loadRes(); const ra = await a, rb = await b;
    const c = code(E.load(undefined, L)); await untilFake(fakes, 2); fakes[1].loadRes(); const rc = await c; return { ra, rb, rc, ready: E.ready, first: fakes[0].terminated, second: fakes[1].terminated, made: fakes.length }; };
  // L5: load #1 in flight, terminate, load #2 starts, THEN #1 finishes late: #1 must not install over #2 and must be torn down; #2 is the live engine
  R.l5 = async () => { const { E, fakes } = mk(); const L = E.acquire("t"); const p1 = code(E.load(undefined, L)); await untilFake(fakes); await E.terminate(L); const p2 = code(E.load(undefined, L)); await untilFake(fakes, 2);
    fakes[0].loadRes(); const r1 = await p1; const readyAfterOld = E.ready; fakes[1].loadRes(); const r2 = await p2; return { r1, r2, readyAfterOld, ready: E.ready, t0: fakes[0].terminated, t1: fakes[1].terminated }; };
  // L6: foreign / stale leases are refused with engine_busy and nothing reaches ffmpeg; the holder is untouched
  R.l6 = async () => { const { E, fakes } = mk(); const stale = E.acquire("old"); stale(); const lease = E.acquire("holder"); await (async () => { const p = E.load(undefined, lease); await untilFake(fakes); fakes[0].loadRes(); await p; })();
    const f = fakes[0], out = {};
    out.terminateNone = await code(E.terminate()); out.terminateStale = await code(E.terminate(stale)); out.loadNone = await code(E.load()); out.loadStale = await code(E.load(undefined, stale));
    out.exec = await code(E.exec(stale, ["x"])); out.useInput = await code(E.useInput(stale, new File([new Uint8Array(8)], "a.mp4"))); out.write = await code(E.writeBytes(stale, "a", new Uint8Array(1)));
    out.read = await code(E.readBytes(stale, "a")); out.remove = await code(E.removeFile(stale, "a"));
    out.touched = f.execs.length + f.writes.length + f.reads.length + f.deletes.length; out.term = f.terminated; out.ready = E.ready; out.busy = E.busy; out.op = E.operation; out.teardown = E.teardownIfIdle();
    out.holderExec = (await E.exec(lease, ["ok"])).code; out.holderExecs = f.execs.length; return out; };
  // L7: the holder's own terminate(lease) works at once (prompt cancellation), a later exec by it fails cleanly, release afterwards is harmless
  R.l7 = async () => { const { E, fakes } = mk(); const lease = E.acquire("holder"); const p = E.load(undefined, lease); await untilFake(fakes); fakes[0].loadRes(); await p;
    await E.terminate(lease); const after = await code(E.exec(lease, ["x"])); lease(); lease(); return { term: fakes[0].terminated, ready: E.ready, after, busy: E.busy, again: (() => { const l = E.acquire("next"); l(); return true; })() }; };
  // L8: a LATE abort (holder already finished, a new operation owns the engine) must not cancel the new owner
  R.l8 = async () => { const { E, fakes } = mk(); const a = E.acquire("A"); const p = E.load(undefined, a); await untilFake(fakes); fakes[0].loadRes(); await p; a();
    const b = E.acquire("B"); const late = await code(E.terminate(a)); return { late, ready: E.ready, term: fakes[0].terminated, busy: E.busy, op: E.operation, bTerminates: await code(E.terminate(b)), readyAfter: E.ready }; };
  // L9: dispose() (editor unmount) is the explicit force path: it stops the engine even while an operation owns it, frees ownership, and the dead lease can do nothing afterwards
  R.l9 = async () => { const { E, fakes } = mk(); const lease = E.acquire("holder"); const p = E.load(undefined, lease); await untilFake(fakes); fakes[0].loadRes(); await p;
    await E.dispose(); const o = { term: fakes[0].terminated, ready: E.ready, busy: E.busy }; o.deadExec = await code(E.exec(lease, ["x"])); o.deadTerminate = await code(E.terminate(lease)); o.execs = fakes[0].execs.length;
    const n = E.acquire("next"); o.reacquired = E.busy; n(); return o; };
  // L10: dispose() during a load that is still in flight: nothing installs
  R.l10 = async () => { const { E, fakes } = mk(); const L = E.acquire("t"); const p = code(E.load(undefined, L)); await untilFake(fakes); await E.dispose(); fakes[0].loadRes(); const res = await p; return { res, ready: E.ready, term: fakes[0].terminated }; };
  // L11: with nobody holding the engine, ffmpeg-state calls without a lease are refused too (they are never "free for all")
  R.l11 = async () => { const { E, fakes } = mk(); const L = E.acquire("t"); const p = E.load(undefined, L); await untilFake(fakes); fakes[0].loadRes(); await p; L(); const o = {};
    o.exec = await code(E.exec(undefined, ["x"])); o.read = await code(E.readBytes(undefined, "a")); o.write = await code(E.writeBytes(undefined, "a", new Uint8Array(1))); o.remove = await code(E.removeFile(undefined, "a")); o.touched = fakes[0].execs.length + fakes[0].reads.length + fakes[0].writes.length + fakes[0].deletes.length; o.ready = E.ready; return o; };
  // L12: teardownIfIdle: refused while owned and while loading; works when idle
  R.l12 = async () => { const { E, fakes } = mk(); const L0 = E.acquire("t"); const p = E.load(undefined, L0); L0(); await untilFake(fakes); const loading = E.teardownIfIdle(); fakes[0].loadRes(); await p; const l = E.acquire("x"); const owned = E.teardownIfIdle(); l(); const idle = E.teardownIfIdle(); return { loading, owned, idle, ready: E.ready, term: fakes[0].terminated }; };
});
const run = (n) => page.evaluate((n) => window.LC[n](), n);

console.log("MOCKED unit tests (controllable fake FFmpeg): load generation guard");
let r = await run("l1");
ok("L1 load finishing AFTER terminate() installs nothing: rejected as cancelled, not ready, the late instance terminated, exactly one instance made", r.res === "cancelled" && !r.ready && r.term >= 1 && r.n === 1, JSON.stringify(r));
r = await run("l2");
ok("L2 terminate() while the worker is starting (worker kill rejects the load): cancelled, not ready", r.res === "cancelled" && !r.ready && r.term >= 1, JSON.stringify(r));
r = await run("l3");
ok("L3 terminate() during the download step: no ffmpeg instance is ever created afterwards", r.res === "cancelled" && !r.ready && r.made === 0, JSON.stringify(r));
r = await run("l4");
ok("L4 two callers share one load: both cancelled by terminate(); a fresh load afterwards installs normally, the cancelled instance stays dead", r.ra === "cancelled" && r.rb === "cancelled" && r.rc === "resolved" && r.ready && r.first >= 1 && r.second === 0 && r.made === 2, JSON.stringify(r));
r = await run("l5");
ok("L5 an old load finishing late must not install over a newer one: old cancelled and terminated, new one is the live engine", r.r1 === "cancelled" && r.readyAfterOld === false && r.r2 === "resolved" && r.ready && r.t0 >= 1 && r.t1 === 0, JSON.stringify(r));
r = await run("l10");
ok("L10 dispose() while a load is in flight: nothing installs, late instance terminated", r.res === "cancelled" && !r.ready && r.term >= 1, JSON.stringify(r));

console.log("\nMOCKED unit tests: ownership");
r = await run("l6");
ok("L6 non-holders (no lease / a stale lease) get engine_busy from terminate, load, exec, useInput, writeBytes, readBytes, removeFile", Object.entries({ terminateNone: 1, terminateStale: 1, loadNone: 1, loadStale: 1, exec: 1, useInput: 1, write: 1, read: 1, remove: 1 }).every(([k]) => r[k] === "engine_busy"), JSON.stringify(r));
ok("L6 ... and the holder's engine is untouched: nothing reached ffmpeg, not terminated, still ready, still busy under the holder's operation, teardownIfIdle refuses, the holder can still use it", r.touched === 0 && r.term === 0 && r.ready && r.busy && r.op === "holder" && r.teardown === false && r.holderExec === 0 && r.holderExecs === 1, JSON.stringify(r));
r = await run("l7");
ok("L7 the holder's own terminate(lease) stops the engine at once; its later use fails cleanly; releasing twice is harmless; the engine can be acquired again", r.term === 1 && !r.ready && r.after === "engine_load" && !r.busy && r.again, JSON.stringify(r));
r = await run("l8");
ok("L8 a late abort of a finished operation cannot cancel the next owner (engine_busy, engine and lease untouched); the new owner can still terminate its own engine", r.late === "engine_busy" && r.ready === true && r.term === 0 && r.busy && r.op === "B" && r.bTerminates === "resolved" && r.readyAfter === false, JSON.stringify(r));
r = await run("l9");
ok("L9 dispose() is the explicit force path: it stops the engine while owned and frees ownership; the dead lease is then refused everywhere, nothing reaches ffmpeg; the engine can be acquired again", r.term === 1 && !r.ready && !r.busy && r.deadExec === "cancelled" && r.execs === 0 && r.reacquired === true, JSON.stringify(r));
r = await run("l11");
ok("L11 with nobody holding the engine, ffmpeg-state calls without a lease are refused as well (no free-for-all)", r.exec === "failed" && r.read === "failed" && r.write === "failed" && r.remove === "failed" && r.touched === 0 && r.ready, JSON.stringify(r));
r = await run("l12");
ok("L12 teardownIfIdle refuses while the engine is starting and while it is owned; when idle it shuts it down", r.loading === false && r.owned === false && r.idle === true && !r.ready && r.term === 1, JSON.stringify(r));

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
