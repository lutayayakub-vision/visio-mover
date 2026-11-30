// Test 3B, group 1, B2: hand-built, deterministic ownership / cancellation / disposal races (no randomness, no sleeps, no timing).
// KIND OF EVIDENCE: MOCKED. The real VideoEngine runs against a FAKE ffmpeg that copies the real @ffmpeg/ffmpeg semantics (read from node_modules/@ffmpeg/ffmpeg/dist/esm/classes.js): terminate() rejects every
//   pending call with Error("called FFmpeg.terminate()") and a call made after terminate() rejects at once with Error("ffmpeg is not loaded, ..."). Nothing here proves real ffmpeg.wasm behaves like that.
//   Every interleaving is forced by holding fake calls (and the engine-download step) and releasing them in a chosen order; "one macrotask" flushes all microtasks, so no assertion depends on elapsed time.
// INDEPENDENCE: assertions read only what the FAKE recorded (instances created, terminate counts, calls on dead instances, files written) and the public results; never the engine's private state.
// KNOWN FINDINGS: checks named [F-1] and [F-2] are EXPECTED TO FAIL on the current code. They state the property the approved requirements ask for and reproduce the two findings of the B1 fuzz deterministically.
//   They are reported, not relaxed. No production code is changed in this group.
//   node tests/video-engine-races.test.mjs      (~15 s)
import { startVite, launch } from "./lib.mjs";
const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };
const J = (o) => JSON.stringify(o);

await page.evaluate(() => {
  const V = window.V; let unhandled = 0; window.addEventListener("unhandledrejection", (e) => { unhandled++; e.preventDefault(); });
  const flush = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });
  const until = async (cond) => { for (let i = 0; i < 60 && !cond(); i++) await flush(); return cond(); };
  const TRAP = "RuntimeError: memory access out of bounds", NOT_LOADED = () => new Error("ffmpeg is not loaded, call `await ffmpeg.load()` first"), TERMINATED = () => new Error("called FFmpeg.terminate()");
  const INFO = { duration: 10, width: 640, height: 360, fps: 30, hasAudio: true, vcodec: "h264", acodec: "aac" };
  const FILE = (n = "c.mp4") => ({ name: n, size: 16, arrayBuffer: async () => new ArrayBuffer(16) });
  const SEG2 = { segments: [{ start: 0, end: 2 }, { start: 3, end: 5 }], quality: "balanced", maxHeight: 0, removeAudio: false, trimMode: "precise" };
  // mode[kind] = "auto" (resolve at once) | "hold" (pending until the test releases it, or terminate() rejects it)
  const mk = ({ hold = [], holdPrefetch = false, holdN = 1 } = {}) => {   // `hold` applies to the first `holdN` instances only; later instances run freely
    const fakes = [], prefetches = [];
    const E = new V.VideoEngine({
      prefetch: () => holdPrefetch ? new Promise((res, rej) => { prefetches.push({ res, rej }); }) : Promise.resolve(),
      createFF: () => {
        const f = { terminated: 0, dead: false, loaded: false, execs: [], writes: [], reads: [], deletes: [], pend: [], after: { exec: 0, write: 0, read: 0, load: 0 }, mode: Object.fromEntries(["load", "exec", "write", "read"].map((k) => [k, hold.includes(k) && fakes.length < holdN ? "hold" : "auto"])), onRead: null, handlers: [] };
        const call = (kind, onOk) => new Promise((res, rej) => {
          if (f.dead) { f.after[kind]++; return rej(NOT_LOADED()); }
          const p = { kind, res: () => res(onOk()), rej }; if (f.mode[kind] === "hold") f.pend.push(p); else p.res();
        });
        f.on = (ev, cb) => { if (ev === "log") f.handlers.push(cb); };
        f.load = () => call("load", () => { f.loaded = true; return true; });
        f.exec = (a) => { f.execs.push(a); return call("exec", () => 0); };
        f.writeFile = (n) => { f.writes.push(n); return call("write", () => true); };
        f.readFile = (n) => { f.reads.push(n); return call("read", () => { if (f.onRead) throw f.onRead; return new Uint8Array(2048); }); };
        f.deleteFile = async (n) => { if (f.dead) throw NOT_LOADED(); f.deletes.push(n); };
        f.terminate = () => { f.terminated++; f.dead = true; f.loaded = false; const p = f.pend.splice(0); p.forEach((x) => x.rej(TERMINATED())); };
        f.release = (kind, v) => { const i = f.pend.findIndex((p) => p.kind === kind); if (i < 0) throw new Error("nothing held: " + kind); const [p] = f.pend.splice(i, 1); p.res(v); };
        f.rejectHeld = (kind, e) => { const i = f.pend.findIndex((p) => p.kind === kind); const [p] = f.pend.splice(i, 1); p.rej(e); };
        fakes.push(f); return f;
      } });
    return { E, fakes, prefetches };
  };
  const settle = (p) => { const o = { done: false, ok: false, e: null }; p.then(() => { o.done = true; o.ok = true; }, (e) => { o.done = true; o.e = e; }); return o; };
  const cd = (o) => (o.ok ? "ok" : o.e?.code ?? (o.e instanceof Error ? "RAW:" + o.e.message.slice(0, 40) : "RAW:" + String(o.e)));
  const R = window.RB = {};
  // run a scenario and report unhandled rejections it caused
  window.runB = async (n) => { const u0 = unhandled; const out = await R[n](); out.unhandled = unhandled - u0; return out; };

  // R1: abort and dispose in the same synchronous tick, exec in flight
  R.r1 = async () => { const { E, fakes } = mk({ hold: ["exec"] }); const c = new AbortController(); const p = settle(E.frameToJpeg(FILE(), INFO, 1, { signal: c.signal }));
    await until(() => fakes[0]?.execs.length); c.abort(); const d = E.dispose(); await d; await until(() => p.done);
    const o = { code: cd(p), term: fakes[0].terminated, busy: E.busy, ready: E.ready };
    const n = settle(E.frameToJpeg(FILE("n.mp4"), INFO, 1)); await until(() => fakes[1] && fakes[1].execs.length === 0 && n.done); o.next = cd(n); o.made = fakes.length; o.nextBusy = E.busy; return o; };
  // R2: dispose while the engine is still downloading: the late download must create nothing
  R.r2 = async () => { const { E, fakes, prefetches } = mk({ holdPrefetch: true }); const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => prefetches.length === 1);
    await E.dispose(); prefetches[0].res(); await until(() => p.done); const o = { code: cd(p), made: fakes.length, busy: E.busy, ready: E.ready };
    const n = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => prefetches.length === 2); prefetches[1].res(); await until(() => n.done); o.next = cd(n); o.madeAfter = fakes.length; o.nextBusy = E.busy; return o; };
  // R3: double dispose with an exec in flight: the instance is terminated exactly once
  R.r3 = async () => { const { E, fakes } = mk({ hold: ["exec"] }); const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => fakes[0]?.execs.length); await Promise.all([E.dispose(), E.dispose()]); await E.dispose(); await until(() => p.done);
    return { code: cd(p), term: fakes[0].terminated, busy: E.busy, ready: E.ready, made: fakes.length }; };
  // R4: the owner's terminate() and the host's dispose() in the same tick; afterwards the old lease is refused by every call
  R.r4 = async () => { const { E, fakes } = mk(); const L = E.acquire("A"); await E.load(undefined, L); const t = E.terminate(L).then(() => "ok", (e) => e.code), d = E.dispose(); const tr = await t; await d;
    const after = {}; for (const [k, f] of Object.entries({ exec: () => E.exec(L, ["x"]), load: () => E.load(undefined, L), read: () => E.readBytes(L, "a"), terminate: () => E.terminate(L) })) { try { await f(); after[k] = "RESOLVED"; } catch (e) { after[k] = e.code ?? "RAW"; } }
    return { terminateResult: tr, term: fakes[0].terminated, busy: E.busy, ready: E.ready, after, made: fakes.length }; };
  // R5: a remount while the OLD engine download is still in flight: only the new session may create an instance, and it is not harmed by the old one finishing
  R.r5 = async () => { const { E, fakes, prefetches } = mk({ holdPrefetch: true }); const a = settle(E.frameToJpeg(FILE("a.mp4"), INFO, 1)); await until(() => prefetches.length === 1); await E.dispose();
    const B = E.acquire("B"); const bl = settle(E.load(undefined, B)); await until(() => prefetches.length === 2);
    prefetches[0].res(); await until(() => a.done); const o = { aCode: cd(a), madeAfterOld: fakes.length, bBusy: E.busy, bOp: E.operation };
    prefetches[1].res(); await until(() => bl.done); o.bLoad = cd(bl); o.made = fakes.length; o.bReady = E.ready; o.term0 = fakes[0]?.terminated; const ex = await E.exec(B, ["x"]).then((r) => r.code, (e) => e.code); o.bExec = ex; B(); o.freed = !E.busy; return o; };
  // R6: an abort that arrives AFTER the operation was discarded by a fatal failure must not cancel the next owner
  R.r6 = async () => { const { E, fakes } = mk({ hold: ["exec"] }); const c = new AbortController(); const a = settle(E.frameToJpeg(FILE(), INFO, 1, { signal: c.signal })); await until(() => fakes[0]?.execs.length);
    fakes[0].rejectHeld("exec", TRAP); await until(() => a.done); const o = { aCode: cd(a), aTerm: fakes[0].terminated, busyAfterA: E.busy, readyAfterA: E.ready };
    const B = E.acquire("B"); await E.load(undefined, B); c.abort(); await flush(); o.b = { busy: E.busy, op: E.operation, ready: E.ready, term1: fakes[1].terminated, made: fakes.length }; o.bExec = (await E.exec(B, ["x"])).code; B(); return o; };
  // R7: three generations: A and B are evicted, C owns the engine; then A and B die late with traps. C must be untouched.
  R.r7 = async () => { const { E, fakes } = mk({ hold: ["exec"], holdN: 2 }); const a = settle(E.frameToJpeg(FILE("a.mp4"), INFO, 1)); await until(() => fakes[0]?.execs.length); await E.dispose();
    const B = E.acquire("B"); await E.load(undefined, B); const b = settle(E.exec(B, ["b"])); await until(() => fakes[1]?.execs.length); await E.dispose();
    const C = E.acquire("C"); await E.load(undefined, C); await flush();
    // the dead instances' pending calls were already rejected by terminate(); a late trap string cannot reach anyone
    await until(() => a.done && b.done); const o = { aCode: cd(a), bCode: cd(b), made: fakes.length, term2: fakes[2].terminated, owner: E.operation, busy: E.busy, ready: E.ready }; o.cExec = (await E.exec(C, ["c"])).code; C(); o.freed = !E.busy; return o; };
  // R8: releasing an old (evicted) lease must not free or disturb the NEW owner
  R.r8 = async () => { const { E, fakes } = mk(); const A = E.acquire("A"); await E.load(undefined, A); await E.dispose(); const B = E.acquire("B"); await E.load(undefined, B); A(); A(); const during = { busy: E.busy, op: E.operation, term: fakes[1].terminated };
    const x = await E.exec(B, ["x"]).then((r) => r.code, (e) => e.code); B(); return { during, x, after: E.busy, made: fakes.length }; };
  // R9: teardownIfIdle() while the owner's engine is downloading must refuse and create nothing; the owner then finishes normally
  R.r9 = async () => { const { E, fakes, prefetches } = mk({ holdPrefetch: true }); const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => prefetches.length === 1); const t = E.teardownIfIdle(); const made = fakes.length; prefetches[0].res(); await until(() => p.done);
    return { teardown: t, madeDuring: made, code: cd(p), term: fakes[0].terminated, busy: E.busy, ready: E.ready }; };
  // R10: an export is evicted BETWEEN its two segments: it reports cancelled; whether it still makes one call on the dead instance is recorded (information)
  R.r10 = async () => { const { E, fakes } = mk({ hold: ["exec"] }); const p = settle(E.export(FILE(), INFO, 360, SEG2)); await until(() => fakes[0]?.execs.length === 1); fakes[0].release("exec"); const d = E.dispose(); await d; await until(() => p.done);
    return { code: cd(p), execsOnInstance: fakes[0].execs.length, callsOnDeadExec: fakes[0].after.exec, term: fakes[0].terminated, busy: E.busy, ready: E.ready, made: fakes.length }; };
  // R11 [F-1]: frameToJpeg when reading the output file fails with an ordinary error: the caller must get a VideoError, not a raw Error
  R.r11 = async () => { const { E, fakes } = mk({ hold: [] }); const L0 = E.acquire("warm"); await E.load(undefined, L0); L0(); fakes[0].onRead = new Error("FS error: thumb.jpg not found");
    const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => p.done); return { code: cd(p), isVideoError: p.e instanceof V.VideoError, busy: E.busy, ready: E.ready, term: fakes[0].terminated }; };
  // R12 [F-2]: low-level calls in flight when the host evicts the lease with dispose(): each must report cancelled
  R.r12 = async () => { const out = {};
    for (const kind of ["write", "exec", "read"]) { const { E, fakes } = mk({ hold: [kind] }); const L = E.acquire("low"); await E.load(undefined, L);
      const p = settle(kind === "write" ? E.writeBytes(L, "w", new Uint8Array(2)) : kind === "exec" ? E.exec(L, ["x"]) : E.readBytes(L, "r")); await until(() => fakes[0].pend.length === 1);
      await E.dispose(); await until(() => p.done); out[kind] = { code: cd(p), busy: E.busy, term: fakes[0].terminated }; }
    return out; };
});

const run = (n) => page.evaluate((x) => window.runB(x), n);
let r;
console.log("\nB2 races (MOCKED fake ffmpeg, deterministic)");
r = await run("r1");
ok("R1 abort + dispose in the same tick (exec in flight): cancelled; the instance is terminated exactly ONCE (no double terminate); idle afterwards; a new session gets a fresh instance and succeeds", r.code === "cancelled" && r.term === 1 && !r.busy && !r.ready === true && r.next === "ok" && r.made === 2 && !r.nextBusy && r.unhandled === 0, J(r));
r = await run("r2");
ok("R2 dispose during the engine download: the late download creates NO instance; the operation is cancelled; a new session then downloads once more and works", r.code === "cancelled" && r.made === 0 && !r.busy && !r.ready && r.next === "ok" && r.madeAfter === 1 && !r.nextBusy && r.unhandled === 0, J(r));
r = await run("r3");
ok("R3 double (and triple) dispose with an exec in flight: terminated exactly once; cancelled; idle", r.code === "cancelled" && r.term === 1 && !r.busy && !r.ready && r.made === 1 && r.unhandled === 0, J(r));
r = await run("r4");
ok("R4 owner terminate() and host dispose() in the same tick: one terminate, idle; afterwards the old lease is refused by exec/load/read/terminate with 'cancelled' and nothing is recreated", r.term === 1 && !r.busy && !r.ready && r.made === 1 && Object.values(r.after).every((c) => c === "cancelled") && r.unhandled === 0, J(r));
r = await run("r5");
ok("R5 remount while the OLD download is in flight: the old download creates nothing (old op cancelled, 0 instances); the NEW session's download creates exactly one instance that works, is never terminated by the old one, and is released normally", r.aCode === "cancelled" && r.madeAfterOld === 0 && r.bBusy && r.bOp === "B" && r.bLoad === "ok" && r.made === 1 && r.bReady && r.bExec === 0 && r.freed && r.unhandled === 0, J(r));
r = await run("r6");
ok("R6 an abort that arrives after the operation was discarded by a fatal trap does NOT cancel the next owner (its instance is not terminated, it stays owner and works)", r.aCode === "memory" && r.aTerm === 1 && !r.busyAfterA && !r.readyAfterA && r.b.busy && r.b.op === "B" && r.b.ready && r.b.term1 === 0 && r.b.made === 2 && r.bExec === 0 && r.unhandled === 0, J(r));
r = await run("r7");
ok("R7 three generations: A and B evicted, C owns the engine; the evicted operations' late failures never reach C (not terminated, still owner, works, released)", r.made === 3 && r.term2 === 0 && r.owner === "C" && r.busy && r.ready && r.cExec === 0 && r.freed && r.unhandled === 0, J(r));
r = await run("r8");
ok("R8 releasing an old evicted lease (twice) does not free or disturb the new owner; the new owner still works and releases normally", r.during.busy && r.during.op === "B" && r.during.term === 0 && r.x === 0 && r.after === false && r.made === 2 && r.unhandled === 0, J(r));
r = await run("r9");
ok("R9 teardownIfIdle() while the owner's engine is downloading refuses (false), creates nothing, and the owner then completes", r.teardown === false && r.madeDuring === 0 && r.code === "ok" && r.term === 0 && !r.busy && r.ready && r.unhandled === 0, J(r));
r = await run("r10");
ok("R10 an export evicted between its two segments reports cancelled, terminated once, idle", r.code === "cancelled" && r.term === 1 && !r.busy && !r.ready && r.made === 1 && r.unhandled === 0, J(r));
console.log(`  (information, R10: the evicted export still issued ${r.execsOnInstance} exec call(s) on the instance, of which ${r.callsOnDeadExec} reached it AFTER it was terminated; the real worker rejects such a call immediately, so it cannot hang)`);
r = await run("r11");
ok("R11 [F-1] frameToJpeg: an ordinary error while reading the output file yields a VideoError (not a raw Error); the engine stays usable (an ordinary error is not fatal); idle afterwards", r.isVideoError && !r.busy && r.ready && r.term === 0, J(r));
r = await run("r12");
ok("R12 [F-2] low-level calls in flight when dispose() evicts their lease: writeBytes, exec and readBytes each report 'cancelled'", ["write", "exec", "read"].every((k) => r[k].code === "cancelled") && ["write", "exec", "read"].every((k) => !r[k].busy && r[k].term === 1), J(r));

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
