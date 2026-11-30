// Test 3B, group 1, B1: seeded randomized-interleaving fuzz of the engine's ownership / cancellation / disposal lifecycle.
// KIND OF EVIDENCE: MOCKED. The real VideoEngine runs; ffmpeg is a FAKE that copies the real @ffmpeg/ffmpeg behaviour (read from node_modules/@ffmpeg/ffmpeg/dist/esm/classes.js):
//   a call made after terminate() rejects at once with Error("ffmpeg is not loaded, ..."), calls pending at terminate() reject with Error("called FFmpeg.terminate()"), a wasm trap rejects with a plain STRING.
//   Nothing here proves real ffmpeg.wasm behaves like the fake; the real-browser evidence is tests/video-engine-crash-recovery.test.mjs.
// INDEPENDENCE: the assertions use (a) a small REFERENCE OWNERSHIP MODEL written here (who should own the engine, who must be refused), (b) facts recorded by the FAKE (which instances exist / are dead / got calls),
//   (c) the injected faults (which operation was trapped, aborted, evicted). They never read the engine's private state.
//   node tests/video-engine-fuzz.test.mjs [sequences=5000] [stepsPerSequence=60] [baseSeed=20261129]      (a failing seed is printed with its action trace; re-run with that seed and sequences=1)
import { startVite, launch } from "./lib.mjs";
const N = +(process.argv[2] ?? 5000), STEPS = +(process.argv[3] ?? 60), BASE = +(process.argv[4] ?? 20261129);
const server = await startVite(); const browser = await launch(); const page = await browser.newPage();
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await page.goto(server.base + "/tests/harness/cleanup.html"); await new Promise((r) => setTimeout(r, 4000));
await page.goto(server.base + "/tests/harness/cleanup.html"); await page.waitForFunction("window.ready === true", { timeout: 60000 });
let total = 0, bad = 0; const failures = [];
const ok = (name, cond, detail = "") => { total++; if (!cond) { bad++; failures.push(name); } console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? "  [" + detail + "]" : ""}`); };

const res = await page.evaluate(async ({ N, STEPS, BASE }) => {
  const V = window.V;
  const NOT_LOADED = () => new Error("ffmpeg is not loaded, call `await ffmpeg.load()` first"), TERMINATED = () => new Error("called FFmpeg.terminate()");
  const TRAP = "RuntimeError: memory access out of bounds";
  const flush = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });   // one macrotask: every microtask chain has finished
  const mulberry = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const INFO = { duration: 10, width: 640, height: 360, fps: 30, hasAudio: true, vcodec: "h264", acodec: "aac" };
  const SETTINGS = { segments: [{ start: 0, end: 2 }, { start: 3, end: 5 }], quality: "balanced", maxHeight: 0, removeAudio: false, trimMode: "precise" };
  let unhandled = 0; window.addEventListener("unhandledrejection", (e) => { unhandled++; e.preventDefault(); });
  const viol = {}, cover = { ops: 0, opsOk: 0, evictedLive: 0, abortEffective: 0, traps: 0, busyRefused: 0, staleCalls: 0, teardownTrue: 0, teardownFalse: 0, dupRelease: 0, ownerTerminate: 0, loadFails: 0, ordinary: 0, callsAfterDead: 0, instances: 0, codes: {} };
  const note = (name, seed, trace, extra, tag) => { const v = (viol[name] ??= { count: 0, first: null, tags: {} }); v.count++; if (tag) { v.tags[tag] = (v.tags[tag] ?? 0) + 1; (v.byTag ??= {})[tag] ??= { seed, extra, trace: trace.slice(-90) }; } if (!v.first) v.first = { seed, extra, trace: trace.slice(-40) }; };

  for (let s = 0; s < N; s++) {
    const seed = BASE + s, rng = mulberry(seed), ri = (n) => Math.floor(rng() * n), trace = [];
    const w = { fakes: [], pend: [], calls: 0, ops: [], leases: [], live: null, trapped: new Set(), ordinaryExec: new Set(), ordinaryWrite: new Set(), anyUnattributed: false, loadFailInjected: false, ownerTerminated: new Set() };
    const mkFF = () => {
      const f = { dead: false, loaded: false, terminated: 0, handlers: [] }; w.fakes.push(f); cover.instances++;
      const pend = (kind, args, onOk) => new Promise((res, rej) => { if (f.dead) { f.callsAfterDead++; cover.callsAfterDead++; return rej(NOT_LOADED()); } w.calls++; w.pend.push({ f, kind, args, res, rej, onOk, op: w.live ? w.live.id : null }); });
      f.on = (ev, cb) => { if (ev === "log") f.handlers.push(cb); };
      f.load = () => pend("load", [], () => { f.loaded = true; return true; });
      f.exec = (args) => { const probe = args.length === 3 && args[2].startsWith("input."); if (probe) for (const m of ["Input #0, mov,mp4, from 'x':", "  Duration: 00:00:10.00, start: 0.000000, bitrate: 1000 kb/s", "  Stream #0:0: Video: h264, yuv420p, 640x360, 30 fps"]) f.handlers.forEach((h) => h({ message: m })); return pend("exec", args, () => (probe ? 1 : 0)); };
      f.writeFile = (n) => pend("write", [n], () => true);
      f.readFile = (n) => pend("read", [n], () => new Uint8Array(2048));
      f.deleteFile = async () => { if (f.dead) { cover.callsAfterDead++; throw NOT_LOADED(); } w.calls++; return true; };
      f.terminate = () => { f.terminated++; f.dead = true; f.loaded = false; for (const p of w.pend.filter((p) => p.f === f)) p.rej(TERMINATED()); w.pend = w.pend.filter((p) => p.f !== f); };
      return f;
    };
    const E = new V.VideoEngine({ createFF: mkFF, prefetch: () => new Promise((res, rej) => { w.calls++; w.pend.push({ f: null, kind: "prefetch", args: [], res, rej, onOk: () => undefined, op: w.live ? w.live.id : null }); }) });
    const opId = (p) => p.op;   // the operation that owned the engine when it made this call (the fake cannot see who calls, but only the owner can reach it)

    const resolveOne = (forceOk) => {
      if (!w.pend.length) return false; const i = ri(w.pend.length), p = w.pend[i]; w.pend.splice(i, 1); const x = rng();
      if (!forceOk && (p.kind === "load" || p.kind === "prefetch") && x < 0.06) { w.loadFailInjected = true; cover.loadFails++; trace.push(`fail ${p.kind}`); return p.rej(new Error("load failed")); }
      if (!forceOk && p.kind === "exec" && x < 0.07) { const id = opId(p); if (id !== null) w.trapped.add(id); cover.traps++; trace.push(`trap exec op${id}`); return p.rej(TRAP); }
      if (!forceOk && p.kind === "exec" && x < 0.10) { const id = opId(p); if (id !== null) w.ordinaryExec.add(id); cover.ordinary++; trace.push(`boom exec op${id}`); return p.rej(new Error("boom")); }
      if (!forceOk && (p.kind === "write" || p.kind === "read") && x < 0.05) { const id = p.kind === "write" ? opId(p) : null; if (id !== null) w.ordinaryWrite.add(id); else w.anyUnattributed = true; cover.ordinary++; trace.push(`io-error ${p.kind} op${id}`); return p.rej(new Error("disk")); }
      trace.push(`ok ${p.kind}${opId(p) !== null ? " op" + opId(p) : ""}`); return p.res(p.onOk());
    };
    const startOp = () => {
      const id = w.ops.length, kind = ["frame", "probe", "export", "low", "low"][ri(5)], ac = kind !== "low" && rng() < 0.5 ? new AbortController() : null;
      const op = { id, kind, ac, aborted: false, evicted: false, settled: false, res: null, expectBusy: w.live !== null, name: kind === "frame" ? "frame capture" : kind === "low" ? "low-" + id : kind, lease: null };
      const file = { name: `c${id}.m${id}`, size: 16, arrayBuffer: async () => new ArrayBuffer(16) };
      let p;
      if (kind === "frame") p = E.frameToJpeg(file, INFO, 1, { signal: ac?.signal });
      else if (kind === "probe") p = E.probe(file, { signal: ac?.signal });
      else if (kind === "export") p = E.export(file, INFO, 360, SETTINGS, { signal: ac?.signal });
      else p = (async () => { const L = E.acquire(op.name); op.lease = L; w.leases.push(op); try { await E.load(undefined, L); await E.writeBytes(L, "w" + id, new Uint8Array(4)); await E.exec(L, ["-op", String(id)]); await E.readBytes(L, "r"); } finally { L(); } })();
      if (!op.expectBusy) w.live = op;
      w.ops.push(op); cover.ops++; trace.push(`start op${id} ${kind}${op.expectBusy ? " (engine owned)" : ""}${ac ? " +signal" : ""}`);
      p.then((v) => { op.res = { ok: true }; }, (e) => { op.res = { err: e }; }).then(() => { op.settled = true; if (w.live === op) w.live = null; });
    };
    const checkState = (when) => {
      if (E.busy !== (w.live !== null)) note("S1 busy state differs from the reference ownership model", seed, trace, `${when}: busy ${E.busy} model ${w.live?.name ?? null}`);
      if (w.live && E.operation !== w.live.name) note("S4 the owner differs from the reference model", seed, trace, `${when}: ${E.operation} vs ${w.live.name}`);
      if (w.fakes.filter((f) => !f.dead).length > 1) note("S2 more than one ffmpeg instance alive at once", seed, trace, when);
      if (E.ready !== w.fakes.some((f) => f.loaded && !f.dead)) note("S3 ready flag differs from the fakes (a loaded, un-terminated instance exists)", seed, trace, `${when}: ready ${E.ready}`);
    };
    const unhandledBefore = unhandled;

    for (let step = 0; step < STEPS; step++) {
      const a = rng();
      if (a < 0.38) resolveOne(false);
      else if (a < 0.58) { if (w.ops.length < 14) startOp(); }
      else if (a < 0.66) { const c = w.ops.filter((o) => !o.settled && o.ac && !o.aborted); if (c.length) { const o = c[ri(c.length)]; o.ac.abort(); o.aborted = true; if (w.live === o) cover.abortEffective++; trace.push(`abort op${o.id}`); } }
      else if (a < 0.73) { const live = w.live; trace.push(`dispose (owner ${live?.name ?? "none"})`); await E.dispose(); if (live) { live.evicted = true; w.live = null; cover.evictedLive++; } }
      else if (a < 0.79) { const expected = w.live === null; const r = E.teardownIfIdle(); trace.push(`teardownIfIdle -> ${r}`); cover[r ? "teardownTrue" : "teardownFalse"]++; if (r !== expected) note("T1 teardownIfIdle result differs from the reference model (true iff nobody owns the engine)", seed, trace, `got ${r} expected ${expected}`); if (r && w.fakes.some((f) => !f.dead)) note("T2 teardownIfIdle returned true but an instance is still alive", seed, trace, ""); }
      else if (a < 0.90) {
        const stale = w.leases.filter((o) => o.lease && w.live !== o);   // released (settled), evicted, or refused: none of these may touch anything
        if (stale.length) {
          const o = stale[ri(stale.length)], L = o.lease, calls0 = w.calls, inst0 = w.fakes.length, m = ri(7);
          const names = ["exec", "load", "terminate", "readBytes", "writeBytes", "removeFile", "useInput"];
          let e = null; try { const f = { name: "z.m0", size: 4, arrayBuffer: async () => new ArrayBuffer(4) }; await [() => E.exec(L, ["x"]), () => E.load(undefined, L), () => E.terminate(L), () => E.readBytes(L, "a"), () => E.writeBytes(L, "a", new Uint8Array(1)), () => E.removeFile(L, "a"), () => E.useInput(L, f)][m](); } catch (x) { e = x; }
          cover.staleCalls++; trace.push(`stale ${names[m]}(op${o.id}'s lease) -> ${e?.code ?? "RESOLVED"}`);
          if (!e || !["failed", "engine_busy", "cancelled"].includes(e.code)) note("L1 a stale/evicted lease was not refused with failed|engine_busy|cancelled", seed, trace, `${names[m]} -> ${e?.code ?? e}`);
          if (w.calls !== calls0 || w.fakes.length !== inst0) note("L2 a refused stale-lease call still reached ffmpeg or created an instance", seed, trace, names[m]);
        }
      }
      else if (a < 0.94) { const lows = w.leases.filter((o) => o.lease && o.settled); if (lows.length) { const o = lows[ri(lows.length)]; o.lease(); cover.dupRelease++; trace.push(`duplicate release op${o.id}`); } }
      else { const o = w.live; if (o && o.lease) { let e = null; try { await E.terminate(o.lease); } catch (x) { e = x; } o.ownerTerminated = true; cover.ownerTerminate++; trace.push(`owner terminate op${o.id} -> ${e?.code ?? "ok"}`); if (e) note("O1 the current owner could not terminate its own engine", seed, trace, e?.code); } }
      await flush(); checkState(`after step ${step}`);
    }
    // drain: every pending call resolves (no further faults); every operation must settle by itself
    let hung = false;
    for (let g = 0; g < 400 && (w.pend.length || w.ops.some((o) => !o.settled)); g++) { if (w.pend.length) resolveOne(true); await flush(); if (!w.pend.length && w.ops.some((o) => !o.settled)) { hung = true; break; } }
    if (hung) note("H1 an operation never settled although nothing is pending (hang)", seed, trace, w.ops.filter((o) => !o.settled).map((o) => o.name).join(","));
    await flush(); checkState("after drain");
    // classify every operation's outcome against the injected faults
    for (const o of w.ops) {
      if (!o.settled) continue;
      const r = o.res, high = o.kind !== "low", code = r.ok ? "ok" : r.err instanceof V.VideoError ? r.err.code : "RAW";
      cover.codes[code] = (cover.codes[code] ?? 0) + 1; if (r.ok) cover.opsOk++; if (code === "engine_busy") cover.busyRefused++;
      const where = `${o.name} (op${o.id}) -> ${code}${r.err && code === "RAW" ? " " + String(r.err?.message ?? r.err).slice(0, 50) : ""}`;
      if (o.expectBusy && code !== "engine_busy") note("C1 an operation started while the engine was owned was not refused with engine_busy", seed, trace, where);
      if (!o.expectBusy && code === "engine_busy") note("C2 engine_busy for an operation that started while nobody owned the engine", seed, trace, where);
      if (code === "RAW" && high) note("C3 a high-level operation leaked a raw (non-VideoError) error", seed, trace, `${where} [${o.kind}${o.evicted ? ", evicted" : ""}${o.aborted ? ", aborted" : ""}]`, `${o.kind}|${String(r.err?.message ?? r.err).slice(0, 24)}`);
      if (code === "RAW" && !high && !(o.evicted || o.ownerTerminated || w.anyUnattributed || w.ordinaryWrite.has(o.id) || w.ordinaryExec.has(o.id))) note("C4 a low-level call leaked a raw error without cancellation or an injected fault", seed, trace, where);
      if (code === "cancelled" && !(o.aborted || o.evicted || o.ownerTerminated)) note("C5 'cancelled' without an abort, an eviction or an owner terminate", seed, trace, where);
      if (code === "memory" && !w.trapped.has(o.id)) note("C6 'memory' without an injected trap in that operation", seed, trace, where);
      if (code === "failed" && !(w.ordinaryExec.has(o.id) || w.ordinaryWrite.has(o.id) || w.anyUnattributed || o.ownerTerminated)) note("C7 'failed' without an injected ordinary error or the operation's own terminate()", seed, trace, `${where} [${o.kind}${o.evicted ? ", EVICTED" : ""}${o.aborted ? ", aborted" : ""}${o.ownerTerminated ? ", owner-terminated" : ""}]`, `${o.kind}|${o.evicted ? "evicted" : "not-evicted"}`);
      if (code === "engine_load" && !(w.loadFailInjected || o.ownerTerminated || o.evicted)) note("C8 'engine_load' without a load failure, owner terminate or eviction", seed, trace, where);
      if (!["ok", "RAW", "engine_busy", "cancelled", "memory", "failed", "engine_load"].includes(code)) note("C9 unexpected error code", seed, trace, where);
    }
    // recovery after ANY history: dispose, then a fresh capture with all calls succeeding must work and leave the engine idle
    await E.dispose(); await flush();
    if (w.fakes.some((f) => !f.dead)) note("Z1 an instance is still alive after the final dispose", seed, trace, "");
    if (E.busy || E.ready) note("Z2 engine still busy/ready after the final dispose", seed, trace, `busy ${E.busy} ready ${E.ready}`);
    const fin = E.frameToJpeg({ name: "fin.m99999", size: 16, arrayBuffer: async () => new ArrayBuffer(16) }, INFO, 1); let fe = null; fin.catch((e) => { fe = e; });
    for (let g = 0; g < 50 && w.pend.length; g++) { resolveOne(true); await flush(); } await flush();
    let finOk = false; try { await fin; finOk = true; } catch { /* reported below */ }
    if (!finOk) note("Z3 a fresh capture after the final dispose did not succeed (recovery after history)", seed, trace, fe?.code ?? String(fe));
    if (E.busy) note("Z4 lease still held after the recovery capture", seed, trace, "");
    await E.dispose(); await flush();
    if (unhandled !== unhandledBefore) note("U1 unhandled promise rejection(s)", seed, trace, String(unhandled - unhandledBefore));
  }
  return { viol, cover, N };
}, { N, STEPS, BASE });

const INV = {
  "S1 busy state differs from the reference ownership model": "busy always equals the reference ownership model (checked after every step)",
  "S4 the owner differs from the reference model": "the reported owner always equals the reference model's owner",
  "S2 more than one ffmpeg instance alive at once": "never more than one ffmpeg instance alive (one core)",
  "S3 ready flag differs from the fakes (a loaded, un-terminated instance exists)": "ready always equals 'a loaded, un-terminated instance exists' (read from the fakes)",
  "T1 teardownIfIdle result differs from the reference model (true iff nobody owns the engine)": "teardownIfIdle() is true exactly when nobody owns the engine",
  "T2 teardownIfIdle returned true but an instance is still alive": "after teardownIfIdle() = true no instance is alive",
  "L1 a stale/evicted lease was not refused with failed|engine_busy|cancelled": "a stale, released or evicted lease is refused (failed | engine_busy | cancelled) on exec/load/terminate/read/write/remove/useInput",
  "L2 a refused stale-lease call still reached ffmpeg or created an instance": "a refused stale-lease call reaches ffmpeg zero times and creates no instance",
  "O1 the current owner could not terminate its own engine": "the current owner can always terminate its own engine",
  "H1 an operation never settled although nothing is pending (hang)": "every operation settles (no hang) once pending calls resolve",
  "C1 an operation started while the engine was owned was not refused with engine_busy": "an operation started while the engine is owned is refused with engine_busy",
  "C2 engine_busy for an operation that started while nobody owned the engine": "engine_busy is never returned when nobody owned the engine",
  "C3 a high-level operation leaked a raw (non-VideoError) error": "probe / frameToJpeg / export never leak a raw (non-VideoError) error",
  "C4 a low-level call leaked a raw error without cancellation or an injected fault": "low-level calls leak a raw error only after cancellation or an injected fault",
  "C5 'cancelled' without an abort, an eviction or an owner terminate": "'cancelled' only follows an abort, an eviction or an owner terminate",
  "C6 'memory' without an injected trap in that operation": "'memory' only follows an injected wasm trap in that operation",
  "C7 'failed' without an injected ordinary error or the operation's own terminate()": "'failed' only follows an injected ordinary error or the operation's own terminate()",
  "C8 'engine_load' without a load failure, owner terminate or eviction": "'engine_load' only follows an injected load failure, an owner terminate or an eviction",
  "C9 unexpected error code": "no unexpected error code",
  "Z1 an instance is still alive after the final dispose": "after the final dispose() no instance is alive",
  "Z2 engine still busy/ready after the final dispose": "after the final dispose() the engine is neither busy nor ready",
  "Z3 a fresh capture after the final dispose did not succeed (recovery after history)": "after ANY history a fresh capture succeeds (recovery)",
  "Z4 lease still held after the recovery capture": "the recovery capture releases its lease",
  "U1 unhandled promise rejection(s)": "no unhandled promise rejections",
};
console.log(`\nB1 fuzz: ${res.N} sequences x ${STEPS} steps (seeds ${BASE}..${BASE + res.N - 1}); coverage: ${JSON.stringify({ ...res.cover, codes: res.cover.codes })}`);
for (const [k, label] of Object.entries(INV)) { const v = res.viol[k]; ok(label, !v, v ? `${v.count} violation(s)${v.tags && Object.keys(v.tags).length ? " by kind " + JSON.stringify(v.tags) : ""}; first seed ${v.first.seed}: ${v.first.extra}; trace tail: ${v.first.trace.slice(-14).join(" | ")}` : ""); }
if (process.env.FULL) for (const [k, v] of Object.entries(res.viol)) for (const [t, f] of Object.entries(v.byTag ?? {})) console.log(`\n--- ${k} / ${t}: seed ${f.seed}: ${f.extra}\n` + f.trace.join("\n"));
for (const k of Object.keys(res.viol)) if (!(k in INV)) ok("unclassified violation " + k, false, JSON.stringify(res.viol[k].first).slice(0, 400));
ok("coverage: the fuzz really exercised evictions, effective aborts, traps, stale calls, teardowns, owner terminates, refusals and instance creation", (() => { const k = Math.min(1, res.N / 5000), c = res.cover; return c.evictedLive > 200 * k && c.abortEffective > 200 * k && c.traps > 200 * k && c.staleCalls > 500 * k && c.teardownTrue > 100 * k && c.teardownFalse > 100 * k && c.ownerTerminate > 50 * k && c.busyRefused > 500 * k && c.instances > 2000 * k && c.opsOk > 500 * k; })(), JSON.stringify(res.cover));
console.log(`\n${total - bad}/${total} passed${bad ? "  FAILED: " + failures.join("; ") : ""}`);
await browser.close(); server.stop(); process.exit(bad ? 1 : 0);
