// Test 3B group 1, F-1 / F-2 corrective phase: regression tests for (F-1) frameToJpeg's output-file read and (F-2) exec / readBytes / writeBytes when their lease is evicted while in flight. Test-only.
// KIND OF EVIDENCE: MOCKED, deterministic (the real VideoEngine; a fake ffmpeg that copies @ffmpeg/ffmpeg's terminate semantics; every interleaving forced by holding fake calls; no sleeps).
//   They prove the engine's reporting and isolation. They do not prove real ffmpeg.wasm behaves like the fake.
//   node tests/video-engine-eviction.test.mjs      (~15 s)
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
        f.emit = (m) => f.handlers.forEach((h) => h({ message: m }));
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
  window.runB = async (n) => { const u0 = unhandled; const out = await R[n](); out.unhandled = unhandled - u0; return out; };
  const lowCall = (E, kind, L) => kind === "write" ? E.writeBytes(L, "w", new Uint8Array(2)) : kind === "exec" ? E.exec(L, ["x"]) : E.readBytes(L, "r");
  // F-2a: each low-level call, held in flight, then the host evicts the lease: cancelled, the instance terminated exactly once, idle
  R.evicted = async () => { const out = {}; for (const kind of ["write", "exec", "read"]) { const { E, fakes } = mk({ hold: [kind] }); const L = E.acquire("low"); await E.load(undefined, L);
      const p = settle(lowCall(E, kind, L)); await until(() => fakes[0].pend.length === 1); await E.dispose(); await until(() => p.done); out[kind] = { code: cd(p), term: fakes[0].terminated, busy: E.busy, ready: E.ready, made: fakes.length }; } return out; };
  // F-2b: the call had already RESOLVED when dispose() ran (its continuation is still queued) and a new owner already started: the old call reports cancelled and returns nothing of the new owner's (log, bytes)
  R.resolvedThenEvicted = async () => { const out = {}; for (const kind of ["write", "exec", "read"]) { const { E, fakes } = mk({ hold: [kind], holdN: 1 }); const A = E.acquire("A"); await E.load(undefined, A);
      const p = settle(lowCall(E, kind, A)); await until(() => fakes[0].pend.length === 1); fakes[0].release(kind); await E.dispose(); const B = E.acquire("B"); const bl = E.load(undefined, B); await until(() => p.done); await bl;
      out[kind] = { code: cd(p), bBusy: E.busy, bOp: E.operation, bReady: E.ready, term1: fakes[1]?.terminated, made: fakes.length }; B(); } return out; };
  // F-2c: DISTINCTIONS preserved. an ordinary write error is still "failed"; a trap in exec is still "memory" (cause kept, instance discarded); the operation's OWN terminate() is NOT eviction (never reported as cancelled by this path)
  R.distinct = async () => { const o = {};
    { const { E, fakes } = mk(); const L = E.acquire("a"); await E.load(undefined, L); fakes[0].mode.write = "hold"; const p = settle(E.writeBytes(L, "w", new Uint8Array(1))); await until(() => fakes[0].pend.length === 1); fakes[0].rejectHeld("write", new Error("No space left on device")); await until(() => p.done); o.ordinaryWrite = { code: cd(p), term: fakes[0].terminated, ready: E.ready, busy: E.busy }; L(); }
    { const { E, fakes } = mk({ hold: ["exec"] }); const L = E.acquire("a"); await E.load(undefined, L); const p = settle(E.exec(L, ["x"])); await until(() => fakes[0].pend.length === 1); fakes[0].rejectHeld("exec", TRAP); await until(() => p.done); o.trapExec = { code: cd(p), cause: typeof p.e?.cause === "string" && /memory access out of bounds/.test(p.e.cause), term: fakes[0].terminated, ready: E.ready, busy: E.busy }; L(); }
    for (const kind of ["write", "exec", "read"]) { const { E, fakes } = mk({ hold: [kind] }); const L = E.acquire("a"); await E.load(undefined, L); const p = settle(lowCall(E, kind, L)); await until(() => fakes[0].pend.length === 1); await E.terminate(L); await until(() => p.done); (o.ownTerminate ??= {})[kind] = { code: cd(p), term: fakes[0].terminated, busy: E.busy }; L(); }
    return o; };
  // F-2d: an old evicted operation must never interfere with a newer owner's instance, files, logs or lease
  R.isolation = async () => { const { E, fakes } = mk({ hold: ["exec"], holdN: 2 }); const A = E.acquire("A"); await E.load(undefined, A); const pa = settle(E.exec(A, ["a"])); await until(() => fakes[0].pend.length === 1); await E.dispose();
    const B = E.acquire("B"); await E.load(undefined, B); const lines = []; const pb = settle(E.exec(B, ["b"], (l) => lines.push(l))); await until(() => fakes[1].execs.length === 1); await until(() => pa.done);
    const o = { aCode: cd(pa) };
    // A, still holding its dead lease, tries everything again, and releases it
    const late = {}; for (const [k, f] of Object.entries({ write: () => E.writeBytes(A, "evil", new Uint8Array(1)), exec: () => E.exec(A, ["evil"]), read: () => E.readBytes(A, "evil"), terminate: () => E.terminate(A), load: () => E.load(undefined, A) })) { try { await f(); late[k] = "RESOLVED"; } catch (e) { late[k] = e.code ?? "RAW"; } } A(); A();
    o.late = late; o.during = { busy: E.busy, op: E.operation, ready: E.ready, term1: fakes[1].terminated, writes1: fakes[1].writes, execs1: fakes[1].execs.length, deletes1: fakes[1].deletes.length, made: fakes.length };
    fakes[1].emit("frame=1"); o.logLines = lines.slice(); fakes[1].release("exec"); await until(() => pb.done); o.b = cd(pb); B(); o.freed = !E.busy; return o; };
  // F-1: frameToJpeg output read. ordinary error -> VideoError "failed" with cause, engine usable; trap -> VideoError "memory", instance discarded, next capture on a fresh instance works; eviction -> cancelled; abort -> cancelled
  R.f1 = async () => { const o = {};
    { const { E, fakes } = mk(); const w = E.acquire("w"); await E.load(undefined, w); w(); fakes[0].onRead = new Error("FS error: thumb.jpg not found"); const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => p.done);
      o.ordinary = { code: cd(p), isVE: p.e instanceof V.VideoError, cause: p.e?.cause instanceof Error, ready: E.ready, term: fakes[0].terminated, busy: E.busy }; fakes[0].onRead = null; const n = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => n.done); o.ordinary.next = cd(n); o.ordinary.made = fakes.length; }
    { const { E, fakes } = mk(); const w = E.acquire("w"); await E.load(undefined, w); w(); fakes[0].onRead = TRAP; const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => p.done);
      o.trap = { code: cd(p), isVE: p.e instanceof V.VideoError, cause: typeof p.e?.cause === "string", ready: E.ready, term: fakes[0].terminated, busy: E.busy }; const n = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => n.done); o.trap.next = cd(n); o.trap.made = fakes.length; }
    { const { E, fakes } = mk({ hold: ["read"] }); const p = settle(E.frameToJpeg(FILE(), INFO, 1)); await until(() => fakes[0]?.pend.length === 1); await E.dispose(); await until(() => p.done); o.evicted = { code: cd(p), busy: E.busy, term: fakes[0].terminated }; }
    { const { E, fakes } = mk({ hold: ["read"] }); const c = new AbortController(); const p = settle(E.frameToJpeg(FILE(), INFO, 1, { signal: c.signal })); await until(() => fakes[0]?.pend.length === 1); c.abort(); await until(() => p.done); o.aborted = { code: cd(p), busy: E.busy, term: fakes[0].terminated }; }
    return o; };
});

const run = (n) => page.evaluate((x) => window.runB(x), n);
let r;
console.log("\nF-1 / F-2 regression (MOCKED fake ffmpeg, deterministic)");
r = await run("evicted");
ok("F-2a evicted while IN FLIGHT: writeBytes, exec and readBytes each report 'cancelled' (not 'failed', not a raw termination error); each instance terminated exactly once; idle; nothing recreated", ["write", "exec", "read"].every((k) => r[k].code === "cancelled" && r[k].term === 1 && !r[k].busy && !r[k].ready && r[k].made === 1) && r.unhandled === 0, J(r));
r = await run("resolvedThenEvicted");
ok("F-2b the call had already resolved when dispose() ran and a new owner already started: the old call still reports 'cancelled' (returns neither log nor bytes); the new owner keeps ownership and its fresh instance (not terminated)", ["write", "exec", "read"].every((k) => r[k].code === "cancelled" && r[k].bBusy && r[k].bOp === "B" && r[k].bReady && r[k].term1 === 0 && r[k].made === 2) && r.unhandled === 0, J(r));
r = await run("distinct");
ok("F-2c an ordinary write error is still 'failed' and does not discard the instance", r.ordinaryWrite.code === "failed" && r.ordinaryWrite.term === 0 && r.ordinaryWrite.ready && r.ordinaryWrite.busy, J(r.ordinaryWrite));
ok("F-2c a wasm trap in exec is still 'memory' with the raw string kept as cause, and the instance is discarded", r.trapExec.code === "memory" && r.trapExec.cause && r.trapExec.term === 1 && !r.trapExec.ready && r.trapExec.busy, J(r.trapExec));
ok("F-2c the operation's OWN terminate() is not eviction: it is never reported as 'cancelled' by this path (writeBytes keeps 'failed'; exec and readBytes keep the raw termination error), exactly as before", Object.values(r.ownTerminate).every((v) => v.code !== "cancelled" && v.term === 1 && v.busy) && r.ownTerminate.write.code === "failed" && r.ownTerminate.exec.code.startsWith("RAW:") && r.ownTerminate.read.code.startsWith("RAW:") && r.unhandled === 0, J(r.ownTerminate));
r = await run("isolation");
ok("F-2d an old evicted operation cannot touch a newer owner: every late write/exec/read/terminate/load with its dead lease is 'cancelled' and reaches nothing; releasing it twice does not free the new owner; the new owner's instance, files, log callback and lease are intact; the new owner completes", r.aCode === "cancelled" && Object.values(r.late).every((c) => c === "cancelled") && r.during.busy && r.during.op === "B" && r.during.ready && r.during.term1 === 0 && r.during.writes1.length === 0 && r.during.execs1 === 1 && r.during.deletes1 === 0 && r.during.made === 2 && r.logLines.length === 1 && r.b === "ok" && r.freed && r.unhandled === 0, J(r));
r = await run("f1");
ok("F-1 an ordinary error reading the output file: a VideoError 'failed' (cause kept), the engine is NOT discarded and the next capture works on the same instance", r.ordinary.code === "failed" && r.ordinary.isVE && r.ordinary.cause && r.ordinary.ready && r.ordinary.term === 0 && !r.ordinary.busy && r.ordinary.next === "ok" && r.ordinary.made === 1, J(r.ordinary));
ok("F-1 a wasm trap while reading the output file: a VideoError 'memory' (raw string kept as cause, no longer a raw leak), the instance is discarded, and the next capture works on a FRESH instance", r.trap.code === "memory" && r.trap.isVE && r.trap.cause && !r.trap.ready === true && r.trap.term === 1 && !r.trap.busy && r.trap.next === "ok" && r.trap.made === 2, J(r.trap));
ok("F-1 evicted while the output file is being read: 'cancelled'; and aborted by its own signal: 'cancelled'; both idle, instance terminated once", r.evicted.code === "cancelled" && !r.evicted.busy && r.evicted.term === 1 && r.aborted.code === "cancelled" && !r.aborted.busy && r.aborted.term === 1 && r.unhandled === 0, J({ evicted: r.evicted, aborted: r.aborted }));

console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
