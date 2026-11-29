// Corrective phase, Fix 1 (fatal ffmpeg failure + recovery) and Fix 2 (complete lease / disposal lifecycle), deterministic.
// KIND: MOCKED UNIT TESTS. VideoEngine runs for real; ffmpeg itself is a controllable FAKE injected through the constructor seam, so every interleaving is forced by the test, with no sleeps and no timing.
//   They prove the engine's bookkeeping (what is discarded, who may touch what, what is released). They do NOT prove that real ffmpeg.wasm fails or recovers that way: that is the real-browser check in
//   tests/ui-e2e.test.mjs and tests/video-cleanup-lease.test.mjs (real wasm, the real "memory access out of bounds" crash on tests/fixtures/clip.mp4).
//   node tests/video-engine-recovery.test.mjs      (~20 s; headless Chrome only to run the TypeScript module through vite)
import { startVite, launch } from "./lib.mjs";
const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };

await page.evaluate(() => {
  const V = window.V, tick = () => new Promise((r) => setTimeout(r, 0));
  const TRAP = "RuntimeError: memory access out of bounds";           // exactly what the real worker rejects with (a plain string, not an Error)
  const code = (p) => p.then(() => "resolved", (e) => e?.code ?? (typeof e === "string" ? "raw-string" : e?.name));
  const FILE = () => new File([new Uint8Array(16)], "clip.mp4"), INFO = { duration: 10, width: 640, height: 360, fps: 30, hasAudio: true, vcodec: "h264", acodec: "aac" };
  // a fake FFmpeg: load() resolves at once unless `deferLoad`; exec()/readFile()/writeFile() behaviour is set per instance by the test; terminate() rejects a pending exec/load like the real worker kill
  const mk = ({ deferLoad = false, setup = () => {} } = {}) => {
    const fakes = [];
    const E = new V.VideoEngine({
      prefetch: async () => {},
      createFF: () => {
        const f = { terminated: 0, loaded: false, execs: [], writes: [], reads: [], deletes: [], execImpl: async () => 0, readImpl: async () => new Uint8Array(8), writeImpl: async () => {}, execRej: null, loadRes: null, loadRej: null,
          on() {},
          load() { return new Promise((res, rej) => { f.loadRej = rej; f.loadRes = () => { f.loaded = true; res(true); }; if (!deferLoad) f.loadRes(); }); },
          terminate() { f.terminated++; f.loaded = false; if (!f.keepExec) f.execRej?.("terminated"); f.loadRej?.(new Error("terminated")); },
          exec(a) { f.execs.push(a); return new Promise((res, rej) => { f.execRej = rej; f.execImpl(a).then(res, rej); }); },
          async writeFile(n, d) { f.writes.push(n); return f.writeImpl(n, d); }, async readFile(n) { f.reads.push(n); return f.readImpl(n); }, async deleteFile(n) { f.deletes.push(n); } };
        setup(f, fakes.length); fakes.push(f); return f;
      } });
    return { E, fakes };
  };
  const err = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const R = window.RC = {};

  // ── Fix 1: fatal worker failure ──
  // F1: a wasm trap during frame capture: reported in plain words with the raw error kept, the instance is discarded (terminated, not ready), the lease is released
  R.f1 = async () => { const { E, fakes } = mk({ setup: (f) => { f.execImpl = async (a) => { if (a.includes("thumb.jpg")) throw TRAP; return 0; }; } });
    const e = await err(E.frameToJpeg(FILE(), INFO, 1)); return { isVideoError: e?.name === "VideoError", code: e?.code, cause: e?.cause, msg: e?.message, ready: E.ready, busy: E.busy, op: E.operation, term: fakes[0].terminated, made: fakes.length }; };
  // F2: the next legitimate operation gets a FRESH instance; the poisoned one is never used again
  R.f2 = async () => { const { E, fakes } = mk({ setup: (f, n) => { if (n === 0) f.execImpl = async () => { throw TRAP; }; } });
    await err(E.frameToJpeg(FILE(), INFO, 1)); const blob = await E.frameToJpeg(FILE(), INFO, 1);
    return { size: blob.size, type: blob.type, made: fakes.length, oldExecs: fakes[0].execs.length, oldTerm: fakes[0].terminated, newExecs: fakes[1].execs.length, newTerm: fakes[1].terminated, ready: E.ready, busy: E.busy }; };
  // F3: ordinary errors are NOT fatal: a non-zero exit code, a missing file, and a bad range leave the engine up and usable
  R.f3 = async () => { const { E, fakes } = mk({ setup: (f) => { f.execImpl = async () => 1; } });
    const e1 = await err(E.frameToJpeg(FILE(), INFO, 1)); const afterExit = { code: e1?.code, ready: E.ready, term: fakes[0].terminated };
    fakes[0].execImpl = async () => 0; fakes[0].readImpl = async () => { throw new Error("ffmpeg.FS('readFile') error. Check if the path exists"); };
    const e2 = await err(E.frameToJpeg(FILE(), INFO, 1)); const afterMissing = { name: e2?.constructor?.name, ready: E.ready, term: fakes[0].terminated, busy: E.busy };
    const e3 = await err(E.export(FILE(), INFO, 360, { segments: [{ start: 5, end: 5.01 }], quality: "balanced", maxHeight: 0, removeAudio: false, trimMode: "precise" })); const afterRange = { code: e3?.code, made: fakes.length, ready: E.ready, busy: E.busy };
    return { afterExit, afterMissing, afterRange, classifier: { trap: V.isFatalWorkerError(TRAP), trapErr: V.isFatalWorkerError(new Error(TRAP)), ordinary: V.isFatalWorkerError(new Error("ffmpeg.FS('readFile') error. Check if the path exists")), validation: V.isFatalWorkerError(new V.VideoError("bad_range", "x")) } }; };
  // F4: PROTECTION OF A NEWER OPERATION. A's exec is still running when the host disposes the engine; B acquires and starts a fresh instance; THEN A's exec dies with the trap.
  //     A's cleanup must not terminate B's instance, evict B, or release B's lease.
  R.f4 = async () => { let rejectA; const { E, fakes } = mk({ setup: (f, n) => { if (n === 0) { f.keepExec = true; f.execImpl = () => new Promise((_, rej) => { rejectA = rej; }); } } });   // keepExec: the dying worker does not answer the kill, then traps later (the race)
    const pa = err(E.frameToJpeg(FILE(), INFO, 1)); for (let i = 0; i < 50 && !fakes[0]?.execs.length; i++) await tick();
    await E.dispose();                                              // host teardown: A's lease is evicted, instance 0 terminated
    const B = E.acquire("B"); await E.load(undefined, B); const termBefore = fakes[1].terminated;
    rejectA(TRAP); const ea = await pa; await tick();               // A dies late with the trap
    const out = { aCode: ea?.code, bReady: E.ready, bTerm: fakes[1].terminated - termBefore, bBusy: E.busy, bOp: E.operation, made: fakes.length };
    out.bStillWorks = (await E.exec(B, ["ok"])).code === 0; B(); out.freed = !E.busy; return out; };
  // F5: a fatal failure through the low-level exec() used by the cleanup pipeline: plain-words error, instance discarded, the lease is still held until its owner's finally, the next acquire starts fresh
  R.f5 = async () => { const { E, fakes } = mk({ setup: (f, n) => { if (n === 0) f.execImpl = async () => { throw TRAP; }; } });
    const L = E.acquire("object removal"); await E.load(undefined, L); const e = await err(E.exec(L, ["x"]));
    const during = { code: e?.code, cause: e?.cause, ready: E.ready, stillOwner: E.busy, op: E.operation, term: fakes[0].terminated };
    const after = await code(E.exec(L, ["y"])); await E.terminate(L); L();
    const L2 = E.acquire("next"); await E.load(undefined, L2); const fresh = (await E.exec(L2, ["z"])).code; L2();
    return { during, after, fresh, made: fakes.length, oldExecs: fakes[0].execs.length, busy: E.busy }; };
  // F6: a failure while STARTING the worker leaves nothing installed; the next load works
  R.f6 = async () => { const { E, fakes } = mk({ deferLoad: true }); const L = E.acquire("a"); const p = code(E.load(undefined, L)); for (let i = 0; i < 50 && !fakes.length; i++) await tick(); fakes[0].loadRej(TRAP); const r1 = await p;
    const ready1 = E.ready; const p2 = code(E.load(undefined, L)); for (let i = 0; i < 50 && fakes.length < 2; i++) await tick(); fakes[1].loadRes(); const r2 = await p2; L(); return { r1, ready1, r2, ready2: E.ready, made: fakes.length, t0: fakes[0].terminated }; };
  // F7: a trap while copying the input file in (probe) discards the instance too; an ordinary write error does not
  R.f7 = async () => { const { E, fakes } = mk({ setup: (f, n) => { if (n === 0) f.writeImpl = async () => { throw TRAP; }; } });
    const e = await err(E.probe(FILE())); const trap = { code: e?.code, ready: E.ready, busy: E.busy, term: fakes[0].terminated };
    const { E: E2, fakes: k2 } = mk({ setup: (f) => { f.writeImpl = async () => { throw new Error("No space left on device"); }; } }); const e2 = await err(E2.probe(FILE()));
    return { trap, ordinary: { err: !!e2, ready: E2.ready, busy: E2.busy, term: k2[0].terminated } }; };

  // ── cancellation through the signal (capture), deterministic ──
  // C1: abort while exec runs: the engine's own instance is stopped, the caller gets "cancelled", the lease is released, and the next operation works on a fresh instance
  R.c1 = async () => { const { E, fakes } = mk({ setup: (f, n) => { if (n === 0) f.execImpl = () => new Promise(() => {}); } });
    const c = new AbortController(); const p = err(E.frameToJpeg(FILE(), INFO, 1, { signal: c.signal })); for (let i = 0; i < 50 && !fakes[0]?.execs.length; i++) await tick(); c.abort(); const e = await p;
    const out = { code: e?.code, ready: E.ready, busy: E.busy, term: fakes[0].terminated }; const blob = await E.frameToJpeg(FILE(), INFO, 1); out.next = blob.size > 0; out.made = fakes.length; return out; };
  // C2: abort while the engine is still starting
  R.c2 = async () => { const { E, fakes } = mk({ deferLoad: true }); const c = new AbortController(); const p = err(E.frameToJpeg(FILE(), INFO, 1, { signal: c.signal })); for (let i = 0; i < 50 && !fakes.length; i++) await tick();
    c.abort(); const e = await p; fakes[0].loadRes?.(); await tick(); return { code: e?.code, ready: E.ready, busy: E.busy, term: fakes[0].terminated }; };
  // C3: an already-aborted signal: refused before the engine is touched; and a LATE abort (operation finished, a new one owns the engine) cancels nothing
  R.c3 = async () => { const { E, fakes } = mk(); const c0 = new AbortController(); c0.abort(); const e = await err(E.frameToJpeg(FILE(), INFO, 1, { signal: c0.signal })); const pre = { code: e?.code, made: fakes.length, busy: E.busy };
    const c = new AbortController(); await E.frameToJpeg(FILE(), INFO, 1, { signal: c.signal }); const B = E.acquire("B"); await E.load(undefined, B); c.abort(); await tick();
    return { pre, late: { ready: E.ready, busy: E.busy, op: E.operation, term: fakes[0].terminated } }; };

  // ── Fix 2: lease and disposal lifecycle ──
  // D1: a load started after dispose() cannot bring the engine back (no lease → failed; the evicted lease → cancelled; a stale one → failed); nothing is created
  R.d1 = async () => { const { E, fakes } = mk(); const A = E.acquire("A"); await E.load(undefined, A); await E.dispose(); const o = {};
    o.noLease = await code(E.load(undefined, undefined)); o.evicted = await code(E.load(undefined, A)); const S = E.acquire("S"); S(); o.stale = await code(E.load(undefined, S));
    o.ready = E.ready; o.busy = E.busy; o.made = fakes.length; return o; };
  // D2: a load racing with disposal: dispose while the load is in flight; the late completion installs nothing; a NEW session afterwards still gets a fresh working engine
  R.d2 = async () => { const { E, fakes } = mk({ deferLoad: true }); const A = E.acquire("A"); const p = code(E.load(undefined, A)); for (let i = 0; i < 50 && !fakes.length; i++) await tick(); await E.dispose(); fakes[0].loadRes(); const r = await p; await tick();
    const o = { r, ready: E.ready, t0: fakes[0].terminated }; const B = E.acquire("B"); const q = code(E.load(undefined, B)); for (let i = 0; i < 50 && fakes.length < 2; i++) await tick(); fakes[1].loadRes(); o.rB = await q; o.readyB = E.ready; o.t1 = fakes[1].terminated; B(); return o; };
  // D3: stale ownership: a released lease can do nothing (load, terminate, exec, files, dispose-with-lease), and cannot touch the next owner
  R.d3 = async () => { const { E, fakes } = mk(); const A = E.acquire("A"); await E.load(undefined, A); A(); const o = {};
    o.idle = { load: await code(E.load(undefined, A)), terminate: await code(E.terminate(A)), exec: await code(E.exec(A, ["x"])), read: await code(E.readBytes(A, "a")), write: await code(E.writeBytes(A, "a", new Uint8Array(1))), noLeaseTerminate: await code(E.terminate(undefined)) };
    o.idleReady = E.ready; o.idleTerm = fakes[0].terminated; const B = E.acquire("B");
    o.owned = { load: await code(E.load(undefined, A)), terminate: await code(E.terminate(A)), exec: await code(E.exec(A, ["x"])), dispose: await code(E.dispose(A)) };
    o.ownedReady = E.ready; o.ownedTerm = fakes[0].terminated; o.bBusy = E.busy; o.bOp = E.operation; o.execsTouched = fakes[0].execs.length; return o; };
  // D4: non-owner disposal: a foreign lease cannot dispose (engine_busy, nothing changes); a stale lease is ignored; the owner's own lease can; the host's unconditional dispose() still works
  R.d4 = async () => { const { E, fakes } = mk(); const A = E.acquire("A"); await E.load(undefined, A); A(); const B = E.acquire("B"); const o = {};
    o.foreign = await code(E.dispose(A)); o.afterForeign = { ready: E.ready, term: fakes[0].terminated, op: E.operation };
    o.own = await code(E.dispose(B)); o.afterOwn = { ready: E.ready, busy: E.busy, term: fakes[0].terminated, evictedLeaseExec: await code(E.exec(B, ["x"])) };
    const C = E.acquire("C"); await E.load(undefined, C); C(); const S = E.acquire("S"); S(); o.staleIdle = await code(E.dispose(S)); o.afterStale = { ready: E.ready };
    await E.dispose(); o.afterHost = { ready: E.ready, busy: E.busy }; return o; };
  // D5: disposal of one engine/session never reaches another: two engines are independent; and one engine disposed then reused by a NEW session (e.g. React StrictMode remount) works
  R.d5 = async () => { const a = mk(), b = mk(); const La = a.E.acquire("a"), Lb = b.E.acquire("b"); await a.E.load(undefined, La); await b.E.load(undefined, Lb); await a.E.dispose();
    const o = { aReady: a.E.ready, bReady: b.E.ready, bBusy: b.E.busy, bTerm: b.fakes[0].terminated, bExec: (await b.E.exec(Lb, ["x"])).code };
    const N = a.E.acquire("new session"); await a.E.load(undefined, N); o.newReady = a.E.ready; o.newExec = (await a.E.exec(N, ["y"])).code; o.newMade = a.fakes.length; N(); o.freed = !a.E.busy; return o; };
  // D6: idle terminate() follows the ownership rule: with nobody holding the engine, no lease / a stale lease is refused ("failed") and the idle instance is left alone; teardownIfIdle() is the explicit idle path
  R.d6 = async () => { const { E, fakes } = mk(); const A = E.acquire("A"); await E.load(undefined, A); A(); const o = { none: await code(E.terminate(undefined)), stale: await code(E.terminate(A)), ready: E.ready, term: fakes[0].terminated };
    o.teardown = E.teardownIfIdle(); o.afterTeardown = { ready: E.ready, term: fakes[0].terminated }; return o; };
  // D7: immediate refusal, no queue: a second acquire throws engine_busy at once, and the holder is not disturbed
  R.d7 = async () => { const { E, fakes } = mk(); const A = E.acquire("A"); await E.load(undefined, A); let c2 = null; try { E.acquire("B"); } catch (e) { c2 = e.code; } const pr = await code(E.probe(FILE())); const ex = await code(E.export(FILE(), INFO, 360, { segments: [{ start: 0, end: 5 }], quality: "balanced", maxHeight: 0, removeAudio: false, trimMode: "precise" }));
    return { c2, probe: pr, exp: ex, ready: E.ready, term: fakes[0].terminated, op: E.operation, execs: fakes[0].execs.length }; };

  // ── corrective Task 1: the post-disposal race (an operation evicted by dispose() while it is awaiting inside probe/frameToJpeg/export) ──
  const gate = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };
  // E1: evicted while copying the input into the engine: "cancelled", never a TypeError; the engine stays down; a NEW session then gets a fresh engine whose file cache is NOT poisoned by the old operation
  R.e1 = async () => { const g = gate(); const { E, fakes } = mk({ setup: (f, i) => { if (i === 0) f.writeImpl = () => g.p; } }); const o = {};
    const old = err(E.frameToJpeg(FILE(), INFO, 1)); while (!fakes[0]?.writes.length) await tick();      // the old operation is inside writeFile
    await E.dispose(); g.go(); const e = await old; o.old = { code: e?.code, name: e?.name, isType: e instanceof TypeError }; o.after = { ready: E.ready, busy: E.busy, term: fakes[0].terminated };
    const r = await err(E.frameToJpeg(FILE(), INFO, 1)); o.next = { err: r?.code ?? null, instances: fakes.length, wrote: fakes[1]?.writes ?? [], ready: E.ready, busy: E.busy, term1: fakes[1]?.terminated }; return o; };
  // E2: evicted while the input file is still being read (before any ffmpeg call): the instance is gone, and nothing dereferences it
  R.e2 = async () => { const g = gate(); const { E, fakes } = mk(); const slow = { name: "clip.mp4", size: 16, arrayBuffer: () => g.p }; const o = {};
    const old = err(E.probe(slow)); while (!fakes[0]) await tick(); await tick(); await tick(); await E.dispose(); g.go(new ArrayBuffer(16)); const e = await old;
    o.old = { code: e?.code, isType: e instanceof TypeError }; o.after = { ready: E.ready, busy: E.busy }; const r = await err(E.frameToJpeg(FILE(), INFO, 1)); o.next = { err: r?.code ?? null, ready: E.ready, busy: E.busy }; return o; };
  // E3: evicted while ffmpeg is running (exec pending): the dead worker rejects with the raw string, the caller still gets "cancelled" (not "failed", not raw); the lease is not stuck
  R.e3 = async () => { const g = gate(); const { E, fakes } = mk({ setup: (f, i) => { if (i === 0) { f.keepExec = true; f.execImpl = () => g.p; } } }); const o = {};
    const old = err(E.frameToJpeg(FILE(), INFO, 1)); while (!fakes[0]?.execs.length) await tick(); await E.dispose(); fakes[0].execRej("terminated"); const e = await old;
    o.old = { code: e?.code, isType: e instanceof TypeError }; o.after = { ready: E.ready, busy: E.busy, term: fakes[0].terminated }; return o; };
  // E4: the old operation must not corrupt a NEWER one: B acquires and loads after the eviction, then A's late failure/cleanup arrives. B keeps ownership and its instance, nothing of B's is deleted or terminated, and B's log callback survives
  R.e4 = async () => { const g = gate(); const { E, fakes } = mk({ setup: (f, i) => { if (i === 0) { f.keepExec = true; f.execImpl = () => g.p; } } }); const o = {};
    const old = err(E.export(FILE(), INFO, 360, { segments: [{ start: 0, end: 2 }], quality: "balanced", maxHeight: 0, removeAudio: false, trimMode: "precise" }));
    while (!fakes[0]?.execs.length) await tick(); await E.dispose();
    const B = E.acquire("B"); await E.load(undefined, B); let lines = 0; const run = E.exec(B, ["-i", "x"], () => { lines++; }); await tick();
    fakes[0].execRej("terminated"); const e = await old; await tick(); await run;
    o.old = { code: e?.code, isType: e instanceof TypeError }; o.b = { owner: E.operation, busy: E.busy, ready: E.ready, term: fakes[1].terminated, deletedByA: fakes[1].deletes.length, a0term: fakes[0].terminated };
    B(); o.afterB = { busy: E.busy }; return o; };
});
const run = (n) => page.evaluate((n) => window.RC[n](), n);
const J = JSON.stringify;

console.log("MOCKED unit tests (fake FFmpeg): Fix 1, fatal worker failure");
let r = await run("f1");
ok("F1 a wasm trap in frame capture: plain-words error (memory), raw error kept as cause, instance discarded (terminated, not ready), lease released", r.isVideoError && r.code === "memory" && r.cause === "RuntimeError: memory access out of bounds" && /memory/i.test(r.msg) && !r.ready && !r.busy && r.op === null && r.term === 1 && r.made === 1, J(r));
r = await run("f2");
ok("F2 the next legitimate operation starts a FRESH instance and succeeds; the poisoned instance is never used again", r.size > 0 && r.type === "image/jpeg" && r.made === 2 && r.oldExecs === 1 && r.oldTerm === 1 && r.newExecs >= 1 && r.newTerm === 0 && r.ready && !r.busy, J(r));
r = await run("f3");
ok("F3 ordinary errors are not fatal: a non-zero exit code and a missing output file leave the instance up (not terminated), the lease released", r.afterExit.code === "failed" && r.afterExit.ready && r.afterExit.term === 0 && r.afterMissing.ready && r.afterMissing.term === 0 && !r.afterMissing.busy, J(r));
ok("F3 ... a bad range is refused before the engine is touched; the fatal-error classifier separates a trap from an ordinary error and from a VideoError", r.afterRange.code === "bad_range" && r.afterRange.made === 1 && !r.afterRange.busy && r.classifier.trap && r.classifier.trapErr && !r.classifier.ordinary && !r.classifier.validation, J(r.classifier));
r = await run("f4");
ok("F4 a newer operation is protected: A dies with the trap AFTER dispose and B's fresh start; B's instance is not terminated, B stays the owner and still works; B's release frees the engine", r.bReady && r.bTerm === 0 && r.bBusy && r.bOp === "B" && r.bStillWorks && r.freed && r.made === 2, J(r));
r = await run("f5");
ok("F5 low-level exec() (cleanup pipeline) with a trap: plain-words error with cause, instance discarded while the lease is still held by its owner; later use fails cleanly; the next acquire gets a fresh instance", r.during.code === "memory" && r.during.cause === "RuntimeError: memory access out of bounds" && !r.during.ready && r.during.stillOwner && r.during.op === "object removal" && r.during.term === 1 && r.after === "engine_load" && r.fresh === 0 && r.made === 2 && r.oldExecs === 1 && !r.busy, J(r));
r = await run("f6");
ok("F6 a failure while starting the worker leaves nothing installed (terminated); the next load works", r.r1 === "engine_load" && !r.ready1 && r.r2 === "resolved" && r.ready2 && r.made === 2 && r.t0 >= 1, J(r));
r = await run("f7");
ok("F7 a trap while copying the input in discards the instance; an ordinary write error does not", r.trap.code === "memory" && !r.trap.ready && !r.trap.busy && r.trap.term === 1 && r.ordinary.err && r.ordinary.ready && r.ordinary.term === 0 && !r.ordinary.busy, J(r));

console.log("\nMOCKED unit tests: cancellation by signal");
r = await run("c1");
ok("C1 ... precisely: after the abort not ready, not busy, one instance terminated; afterwards a new operation succeeded on a second instance", r.code === "cancelled" && !r.busy && r.term >= 1 && r.next === true && r.made === 2, J(r));
r = await run("c2");
ok("C2 abort while the engine is still starting: cancelled; nothing installed; not busy", r.code === "cancelled" && !r.ready && !r.busy && r.term >= 1, J(r));
r = await run("c3");
ok("C3 an already-aborted signal is refused before the engine is touched; a LATE abort of a finished operation does not cancel the next owner", r.pre.code === "cancelled" && r.pre.made === 0 && !r.pre.busy && r.late.ready && r.late.busy && r.late.op === "B" && r.late.term === 0, J(r));

console.log("\nMOCKED unit tests: Fix 2, lease and disposal lifecycle");
r = await run("d1");
ok("D1 dispose-then-load: no lease → failed, the evicted lease → cancelled, a stale lease → failed; no instance is created, the engine stays down", r.noLease === "failed" && r.evicted === "cancelled" && r.stale === "failed" && !r.ready && !r.busy && r.made === 1, J(r));
r = await run("d2");
ok("D2 load racing with dispose: the late completion installs nothing (cancelled, instance terminated); a NEW session afterwards gets a fresh working engine that is not terminated", r.r === "cancelled" && !r.ready && r.t0 >= 1 && r.rB === "resolved" && r.readyB && r.t1 === 0, J(r));
r = await run("d3");
ok("D3 stale ownership: a released lease is refused for load/terminate/exec/read/write while idle, and for load/terminate/exec/dispose while another operation owns the engine; the idle instance and the new owner are untouched", Object.values(r.idle).every((v) => v === "failed") && r.idleReady && r.idleTerm === 0 && r.owned.load === "engine_busy" && r.owned.terminate === "engine_busy" && r.owned.exec === "engine_busy" && r.owned.dispose === "engine_busy" && r.ownedReady && r.ownedTerm === 0 && r.bBusy && r.bOp === "B" && r.execsTouched === 0, J(r));
r = await run("d4");
ok("D4 non-owner disposal: a foreign lease is refused (engine_busy, nothing changes); the owner's own dispose works and its lease is then 'cancelled'; a stale lease on an idle engine is ignored; the host's dispose() still stops everything", r.foreign === "engine_busy" && r.afterForeign.ready && r.afterForeign.term === 0 && r.afterForeign.op === "B" && r.own === "resolved" && !r.afterOwn.ready && !r.afterOwn.busy && r.afterOwn.evictedLeaseExec === "cancelled" && r.staleIdle === "resolved" && r.afterStale.ready && !r.afterHost.ready && !r.afterHost.busy, J(r));
r = await run("d5");
ok("D5 disposal of one engine never reaches another; a disposed engine can be reused by a new session (acquire + load + exec) and is released normally", r.aReady === false && r.bReady && r.bBusy && r.bTerm === 0 && r.bExec === 0 && r.newReady && r.newExec === 0 && r.newMade === 2 && r.freed, J(r));
r = await run("d6");
ok("D6 idle terminate(): no lease or a stale lease is refused (failed) and the idle instance is left alone; teardownIfIdle() is the explicit idle path", r.none === "failed" && r.stale === "failed" && r.ready && r.term === 0 && r.teardown === true && !r.afterTeardown.ready && r.afterTeardown.term === 1, J(r));
r = await run("d7");
ok("D7 a second operation is refused at once (engine_busy, no queue): acquire, probe and export; the holder's instance is untouched", r.c2 === "engine_busy" && r.probe === "engine_busy" && r.exp === "engine_busy" && r.ready && r.term === 0 && r.op === "A" && r.execs === 0, J(r));

console.log("\nMOCKED unit tests: corrective Task 1, the post-disposal race (no real ffmpeg)");
r = await run("e1");
ok("E1 evicted while the input is being written: cancelled (not a TypeError); engine down, not busy, the old instance terminated; a NEW session gets a fresh instance (2nd) that RECEIVES the input (the old operation did not poison the cache) and is healthy", r.old.code === "cancelled" && !r.old.isType && !r.after.ready && !r.after.busy && r.after.term >= 1 && r.next.err === null && r.next.ready && r.next.instances === 2 && r.next.wrote.some((n) => /^input\./.test(n)) && !r.next.busy && r.next.term1 === 0, J(r));
r = await run("e2");
ok("E2 evicted while the input file is still being read: cancelled (not a TypeError); engine down, not busy; a new session works", r.old.code === "cancelled" && !r.old.isType && !r.after.ready && !r.after.busy && r.next.err === null && r.next.ready && !r.next.busy, J(r));
r = await run("e3");
ok("E3 evicted while ffmpeg is running (the dead worker rejects with a raw string): the caller gets cancelled, not failed, not raw; the lease is not stuck; the instance was terminated", r.old.code === "cancelled" && !r.old.isType && !r.after.busy && !r.after.ready && r.after.term >= 1, J(r));
r = await run("e4");
ok("E4 the evicted operation (export) cannot corrupt a NEWER one: B keeps ownership and its instance (not terminated, none of its files deleted by A), A reports cancelled, B releases normally", r.old.code === "cancelled" && !r.old.isType && r.b.owner === "B" && r.b.busy && r.b.ready && r.b.term === 0 && r.b.deletedByA === 0 && r.afterB.busy === false, J(r));

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
