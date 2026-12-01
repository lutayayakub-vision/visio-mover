/**
 * VISIOMOVER video engine: FFmpeg compiled to WebAssembly (single-thread build, so no special server headers are needed).
 * Everything runs in the user's browser, on their device. The original File is only read, never changed.
 *
 * Why not a server: Netlify functions are capped at a 6 MB request/response and 60 s (15 min background, 256 KB payload),
 * so video cannot be uploaded, processed and returned there. Browser-side processing is free and keeps files private.
 */
import { FFmpeg } from "@ffmpeg/ffmpeg";
import coreJsUrl from "@ffmpeg/core?url";
import coreWasmUrl from "@ffmpeg/core/wasm?url";

/** Shown to the person whenever the engine cannot start (download failed, worker or core script failed to load, or no answer within LOAD_TIMEOUT_MS). */
const ENGINE_START_FAILED = "The video processing engine could not start. Please check your connection and try again.";
/** The wasm is already downloaded (prefetch) when this clock starts, so starting the worker normally takes seconds. */
const LOAD_TIMEOUT_MS = 30_000;
export type VideoErrorCode = "unsupported" | "corrupt" | "too_large" | "memory" | "engine_load" | "cancelled" | "failed" | "bad_range" | "engine_busy";
export class VideoError extends Error {
  code: VideoErrorCode;
  constructor(code: VideoErrorCode, message: string) { super(message); this.code = code; this.name = "VideoError"; }
}

const MB = 1024 * 1024;
export type VideoProfile = { mobile: boolean; maxFileBytes: number; maxMinutesComfortable: number };

/** Limits for in-browser video work. 50 MB matches the storage bucket's per-file cap; phones get a lower, safer ceiling. */
export function videoProfile(): VideoProfile {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = nav?.userAgent ?? "";
  const mem = (nav as unknown as { deviceMemory?: number } | undefined)?.deviceMemory;
  const mobile = /Android|iPhone|iPad|iPod/i.test(ua) || (!!nav && nav.maxTouchPoints > 1 && /Mac/i.test(nav.platform ?? "")) || (mem !== undefined && mem <= 2);
  return mobile ? { mobile, maxFileBytes: 30 * MB, maxMinutesComfortable: 2 } : { mobile, maxFileBytes: 50 * MB, maxMinutesComfortable: 5 };
}

export type VideoInfo = { duration: number; width: number; height: number; fps: number | null; hasAudio: boolean; vcodec: string | null; acodec: string | null };

/** Pulls stream details out of ffmpeg's `-i` banner. */
export function parseFfmpegInfo(log: string): VideoInfo | null {
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(log);
  const v = /Stream #\d+:\d+[^\n]*?: Video: ([A-Za-z0-9_]+)[^\n]*?\b(\d{2,5})x(\d{2,5})\b[^\n]*/.exec(log);
  if (!v) return null;
  const a = /Stream #\d+:\d+[^\n]*?: Audio: ([A-Za-z0-9_]+)/.exec(log);
  const fps = /(\d+(?:\.\d+)?) fps/.exec(v[0]);
  const duration = d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0;
  return { duration, width: +v[2], height: +v[3], fps: fps ? +fps[1] : null, hasAudio: !!a, vcodec: v[1], acodec: a ? a[1] : null };
}

export type QualityPreset = "high" | "balanced" | "small";
export const QUALITY: Record<QualityPreset, { label: string; crf: number; audioK: number; hint: string }> = {
  high: { label: "High", crf: 20, audioK: 160, hint: "Best looks, larger file" },
  balanced: { label: "Balanced", crf: 26, audioK: 128, hint: "Good looks, much smaller" },
  small: { label: "Small", crf: 32, audioK: 96, hint: "Smallest file, softer picture" },
};
export const RESOLUTIONS = [{ id: 0, label: "Original size" }, { id: 1080, label: "1080p" }, { id: 720, label: "720p" }, { id: 480, label: "480p" }, { id: 360, label: "360p" }];

export type Segment = { start: number; end: number };
export type VideoSettings = {
  segments: Segment[];
  quality: QualityPreset;
  /** Optional override of the preset's CRF (18 best .. 36 smallest). */
  crf?: number;
  /** Cap the height (0 = keep). Never enlarges. */
  maxHeight: number;
  removeAudio: boolean;
  /** "fast" copies the streams without re-encoding (instant, but starts at the nearest keyframe). Falls back to precise when not possible. */
  trimMode: "precise" | "fast";
};

export type VideoExportResult = { blob: Blob; ext: "mp4"; mime: "video/mp4"; ms: number; mode: "reencode" | "copy"; durationExpected: number };

const fmt = (n: number) => n.toFixed(3);
const timeToSec = (h: string, m: string, s: string) => +h * 3600 + +m * 60 + +s;

export function validateSegments(segs: Segment[], duration: number): Segment[] {
  const out = segs.map((s) => ({ start: Math.max(0, s.start), end: Math.min(duration || Infinity, s.end) })).filter((s) => s.end - s.start >= 0.1).sort((a, b) => a.start - b.start);
  if (out.length === 0) throw new VideoError("bad_range", "Choose a start and end at least 0.1 seconds apart.");
  for (let i = 1; i < out.length; i++) if (out[i].start < out[i - 1].end - 0.001) throw new VideoError("bad_range", "Clips overlap. Adjust the start or end times so they don't overlap.");
  return out;
}

/** The text of whatever was thrown. ffmpeg.wasm rejects with a plain STRING for a wasm trap ("RuntimeError: memory access out of bounds"), not an Error. */
function thrownText(e: unknown): string { return typeof e === "string" ? e : e instanceof Error ? e.message : ""; }
/** A failure of the ffmpeg worker itself (a wasm trap, an allocation failure, a dead worker) as opposed to an ordinary error such as a missing file or a bad argument. */
const FATAL_WORKER = /memory access out of bounds|RuntimeError|unreachable|Aborted|out of memory|Cannot allocate|allocation failed|call stack|RangeError|worker|terminated/i;
export function isFatalWorkerError(e: unknown): boolean { return !(e instanceof VideoError) && FATAL_WORKER.test(thrownText(e)); }

/** Plain-language message for a failed ffmpeg run. The raw error is kept as `cause`. */
export function explainFailure(log: string, thrown?: unknown): VideoError {
  const e = explainFailureCore(log, thrown); if (thrown !== undefined) (e as { cause?: unknown }).cause = thrown; return e;
}
function explainFailureCore(log: string, thrown?: unknown): VideoError {
  const t = `${log}\n${thrownText(thrown)}`;
  if (/moov atom not found|Invalid data found|could not find codec parameters|End of file/i.test(t)) return new VideoError("corrupt", "This video looks damaged or incomplete, so it can't be processed.");
  if (/Unknown decoder|Decoder .* not found|Unsupported codec|Unsupported pixel|not implemented|Could not find tag/i.test(t)) return new VideoError("unsupported", "This video uses a format the editor can't process (try MP4/H.264, MOV or WEBM).");
  // checked last: ffmpeg prints "Aborted()" after ANY fatal error, so only treat it as memory when nothing more specific matched
  if (/out of memory|Cannot allocate|memory access out of bounds|allocation failed|RangeError|Aborted\(OOM/i.test(t)) return new VideoError("memory", "This device ran out of memory while processing. Try a shorter clip, a lower resolution or the Small quality, and close other tabs.");
  return new VideoError("failed", "The video couldn't be processed. Try Balanced quality, a lower resolution, or a shorter clip.");
}

type Progress = (fraction: number) => void;

/** Proof of ownership: acquire() returns it (calling it releases) and every operation that touches ffmpeg state must present it. A stale or foreign lease never reaches the engine. */
export type Lease = () => void;

export class VideoEngine {
  private ff: FFmpeg | null = null;
  private loading: Promise<void> | null = null;
  private log: string[] = [];
  private inputName: string | null = null;
  private inputFile: Blob | null = null;
  private onLogLine: ((l: string) => void) | null = null;
  // Exclusive ownership: ffmpeg has ONE core and ONE in-memory filesystem (fixed file names, one log), and the only way to stop a running exec is to
  // terminate the whole instance. So at most one operation may use the engine at a time; a second one is refused at once (never queued, so nothing can deadlock).
  private owner: Lease | null = null;
  private ownerOp: string | null = null;
  private evicted = new WeakSet<Lease>();   // leases whose owner was removed by dispose(): their holders get "cancelled", not a confusing "busy"
  private gen = 0;                    // bumped by terminate(): a load() that finishes later must not install its instance
  private pending: FFmpeg | null = null;   // instance being loaded (so terminate() can stop it before it is ready)

  /** Test seam only: lets a test supply a controllable ffmpeg and download step. The app always uses the defaults. */
  constructor(private readonly deps: { createFF?: () => FFmpeg; prefetch?: (url: string, onProgress?: Progress) => Promise<void>; loadTimeoutMs?: number } = {}) {}

  /** ff.load() with a deadline. The library gives no error when the worker SCRIPT itself fails to load (no worker onerror), so load() would never settle and the lease would be held for ever.
   *  Exactly one outcome is honoured (`done`); the timer is cleared on every path; a late completion or late rejection of ff.load after the deadline is swallowed here (both handlers are attached, so nothing is unhandled)
   *  and touches no engine state: the caller (which checks its generation) terminates the instance it created. */
  private loadWithin(ff: FFmpeg, cfg: { coreURL: string; wasmURL: string }): Promise<void> {
    const ms = this.deps.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => { if (done) return; done = true; reject(new VideoError("engine_load", ENGINE_START_FAILED)); }, ms);
      ff.load(cfg).then(
        () => { if (done) return; done = true; clearTimeout(timer); resolve(); },
        (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    });
  }

  get ready() { return !!this.ff?.loaded; }
  /** True while an operation owns the engine. */
  get busy() { return this.owner !== null; }
  get operation() { return this.ownerOp; }

  /** Takes exclusive ownership. Throws VideoError("engine_busy") WITHOUT touching the engine when it is taken. The returned release is idempotent; call it in a finally. */
  acquire(op: string): Lease {
    if (this.owner) throw new VideoError("engine_busy", `The video engine is busy (${this.ownerOp}). Wait for it to finish or cancel it, then try again.`);
    let released = false;
    const release: Lease = () => { if (released) return; released = true; if (this.owner === release) { this.owner = null; this.ownerOp = null; } };
    this.owner = release; this.ownerOp = op;
    return release;
  }
  /** Who may touch the engine. EVERY call that reads or changes ffmpeg state (load, terminate, exec, files) needs the CURRENT lease: a foreign or missing lease while somebody owns the engine → engine_busy,
   *  a lease removed by dispose() → cancelled, a stale lease or none while idle → failed. The engine is untouched in every refusal. The only calls that need no lease are the engine's own lifecycle
   *  capabilities, which are explicit: teardownIfIdle() (refuses unless idle) and dispose() (the host going away). */
  private guard(lease: Lease | undefined) {
    if (lease && lease !== this.owner && this.evicted.has(lease)) throw new VideoError("cancelled", "The video engine was shut down.");
    if (this.owner) { if (lease !== this.owner) throw new VideoError("engine_busy", `The video engine is busy (${this.ownerOp}). Wait for it to finish or cancel it, then try again.`); return; }
    throw new VideoError("failed", "The video engine can only be used by an operation that holds it (acquire first).");
  }
  /** Fatal worker failure: drop THIS instance (and only this one) so it can never be reused. `ff` is the instance the failing call ran on; if the engine has since been torn down or replaced
   *  (by a cancel, a dispose or a newer operation), the engine's current instance is not ours to touch. The lease is NOT released here: its owner's finally does that. */
  private discard(ff: FFmpeg): boolean {
    if (this.ff !== ff) return false;
    this.gen++; this.ff = null; this.inputName = null; this.inputFile = null;
    try { ff.terminate(); } catch { /* already dead */ }
    return true;
  }
  /** One ffmpeg call. A fatal worker failure discards the instance; the caller still gets an error to report. */
  private async call<T>(ff: FFmpeg, fn: () => Promise<T>): Promise<T> {
    try { return await fn(); }
    catch (e) { if (isFatalWorkerError(e)) this.discard(ff); throw e; }
  }
  /** exec on a given instance. ANY rejection of exec is a worker failure (an ordinary ffmpeg error is a non-zero exit code, not a rejection). If this instance is still the engine's, it is discarded and the
   *  failure is reported in plain words with the raw error as `cause`; if it is not (we were cancelled/disposed), the raw error is rethrown for the caller's cancellation handling. */
  private async execOn(ff: FFmpeg, args: string[]): Promise<number> {
    try { return await ff.exec(args); }
    catch (e) { if (this.discard(ff)) throw explainFailure(this.log.join("\n"), e); throw e; }
  }
  /** Cancels the operation that holds `lease` when `signal` aborts: stops the engine (the only way to interrupt ffmpeg). A late abort, after the lease is gone, is refused by terminate() and ignored. */
  private watch(lease: Lease, signal?: AbortSignal): () => void {
    if (signal?.aborted) throw new VideoError("cancelled", "Cancelled.");
    if (!signal) return () => {};
    const abort = () => { this.terminate(lease).catch(() => { /* already finished: a later owner must not be cancelled by a late abort */ }); };
    signal.addEventListener("abort", abort, { once: true });
    return () => signal.removeEventListener("abort", abort);
  }
  /** Shuts the engine down only when nobody owns it and it is not starting up (an early refusal must free an instance left by an earlier operation, never one in use). */
  teardownIfIdle(): boolean {
    if (this.owner || this.loading) return false;
    this.forceTerminate();
    return true;
  }

  /** Downloads and starts the engine (about 31 MB, cached by the browser after the first time). */
  async load(onDownload: Progress | undefined, lease: Lease): Promise<void> {
    this.guard(lease);
    if (this.ready) return;
    if (!this.loading) {
      const g = this.gen;
      const run = (async () => {
        const base = (import.meta.env.VITE_FFMPEG_CORE_BASE_URL as string | undefined)?.replace(/\/$/, "");
        const coreURL = base ? `${base}/ffmpeg-core.js` : coreJsUrl;
        const wasmURL = base ? `${base}/ffmpeg-core.wasm` : coreWasmUrl;
        try {
          await (this.deps.prefetch ?? prefetchWithProgress)(wasmURL, onDownload); // visible progress; the next fetch is served from the HTTP cache
          if (g !== this.gen) throw new VideoError("cancelled", "The video engine was shut down while it was starting.");
          const ff = this.deps.createFF ? this.deps.createFF() : new FFmpeg();
          ff.on("log", ({ message }) => { if (ff !== this.ff && ff !== this.pending) return; if (this.log.length > 400) this.log.splice(0, 200); this.log.push(message); this.onLogLine?.(message); });
          this.pending = ff;
          await this.loadWithin(ff, { coreURL, wasmURL });
          if (g !== this.gen) { ff.terminate(); throw new VideoError("cancelled", "The video engine was shut down while it was starting."); }
          this.pending = null; this.ff = ff;
        } catch (e) {
          if (g !== this.gen) throw new VideoError("cancelled", "The video engine was shut down while it was starting.");   // terminate() already stopped whatever was starting
          this.pending?.terminate(); this.pending = null; this.ff = null;
          throw new VideoError("engine_load", ENGINE_START_FAILED);
        }
      })();
      const tracked: Promise<void> = run.finally(() => { if (this.loading === tracked) this.loading = null; });
      this.loading = tracked;
    }
    return this.loading;
  }

  /** The instance the CURRENT owner may use. A lease that was removed (dispose) is refused by guard() as "cancelled"; an owner whose instance was stopped under it (its own abort, a fatal failure) gets "cancelled" too,
   *  so no caller ever dereferences a missing instance. */
  private instanceFor(lease: Lease): FFmpeg {
    this.guard(lease);
    if (!this.ff) throw new VideoError("cancelled", "The video engine was shut down.");
    return this.ff;
  }
  /** A low-level call whose lease was removed by dispose() while it was in flight: whatever it was doing, the host went away, so it reports "cancelled" (never "failed", never a raw termination error), and it must not
   *  read anything a newer owner has since started (the shared log). Ordinary errors, fatal traps and the operation's OWN terminate() are NOT eviction and keep their own reporting. */
  private refuseIfEvicted(lease: Lease) { if (this.evicted.has(lease)) throw new VideoError("cancelled", "The video engine was shut down."); }
  private evictedOr(lease: Lease, e: unknown, otherwise?: () => unknown): unknown {
    if (this.evicted.has(lease)) return e instanceof VideoError && e.code === "cancelled" ? e : new VideoError("cancelled", "The video engine was shut down.");
    return otherwise ? otherwise() : e;
  }
  /** True when this operation was cancelled by abort or removed by dispose(): it must report "cancelled", never a raw error. */
  private wasCancelled(lease: Lease, signal?: AbortSignal): boolean { return !!signal?.aborted || this.evicted.has(lease); }
  private async put(lease: Lease, file: Blob, name: string) {
    const ff = this.instanceFor(lease);
    if (this.inputName === name && this.inputFile === file) return;
    if (this.inputName) { try { await ff.deleteFile(this.inputName); } catch { /* already gone */ } }
    let data: Uint8Array;
    try { data = new Uint8Array(await file.arrayBuffer()); } catch (e) { throw explainFailure("", e); }
    this.instanceFor(lease);                                        // we may have been evicted while reading the file
    if (this.ff !== ff) throw new VideoError("cancelled", "The video engine was shut down.");
    try { await this.call(ff, async () => ff.writeFile(name, data)); }
    catch (e) { throw explainFailure("", e); }
    // only record the cache for the instance that really holds the file: an old operation must never mark a NEWER instance as already holding its input
    if (this.ff !== ff || this.owner !== lease) throw new VideoError("cancelled", "The video engine was shut down.");
    this.inputName = name; this.inputFile = file;
  }

  /** Reads duration, size and codecs using ffmpeg itself (works even for formats the browser can't play). */
  async probe(file: File, opts: { onDownload?: Progress; signal?: AbortSignal } = {}): Promise<VideoInfo> {
    if (opts.signal?.aborted) throw new VideoError("cancelled", "Cancelled.");
    const release = this.acquire("probe");
    let unwatch = () => {};
    try {
      unwatch = this.watch(release, opts.signal);
      await this.load(opts.onDownload, release);
      const ext = (file.name.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "");
      const name = `input.${ext || "mp4"}`;
      await this.put(release, file, name);
      this.log = [];
      try { await this.execOn(this.instanceFor(release), ["-hide_banner", "-i", name]); } catch (e) { if (e instanceof VideoError) throw e; /* a non-zero exit without an output file is normal; the banner is what we need */ }
      const info = parseFfmpegInfo(this.log.join("\n"));
      if (!info) throw explainFailure(this.log.join("\n"));
      return info;
    } catch (e) { if (this.wasCancelled(release, opts.signal)) throw new VideoError("cancelled", "Cancelled."); throw e; }
    finally { unwatch(); release(); }
  }

  // ── low-level access for the video-cleanup pipeline (additive; the editor does not use these) ──
  /** Copies the user's file into the engine's memory filesystem (read only; the File itself is never modified). */
  async useInput(lease: Lease, file: File): Promise<string> {
    this.guard(lease);
    await this.load(undefined, lease);
    const ext = (file.name.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp4";
    const name = `input.${ext}`;
    await this.put(lease, file, name);
    return name;
  }
  /** Runs ffmpeg and returns its exit code with the log text. Throws only if the engine itself is gone. */
  async exec(lease: Lease, args: string[], onLine?: (line: string) => void): Promise<{ code: number; log: string }> {
    this.guard(lease);
    if (!this.ff) throw new VideoError("engine_load", "The video engine is not running.");
    this.log = []; this.onLogLine = onLine ?? null;
    try { const code = await this.execOn(this.ff, args); this.refuseIfEvicted(lease); return { code, log: this.log.join("\n") }; }
    catch (e) { throw this.evictedOr(lease, e); }
    finally { if (this.owner === lease) this.onLogLine = null; }
  }
  async writeBytes(lease: Lease, name: string, data: Uint8Array) { this.guard(lease); const ff = this.ff; if (!ff) throw new VideoError("engine_load", "The video engine is not running."); try { await this.call(ff, () => ff.writeFile(name, data)); this.refuseIfEvicted(lease); } catch (e) { throw this.evictedOr(lease, e, () => explainFailure("", e)); } }
  async readBytes(lease: Lease, name: string): Promise<Uint8Array> { this.guard(lease); const ff = this.ff; if (!ff) throw new VideoError("engine_load", "The video engine is not running."); try { const data = (await this.call(ff, () => ff.readFile(name))) as Uint8Array; this.refuseIfEvicted(lease); return data; } catch (e) { throw this.evictedOr(lease, e); } }
  async removeFile(lease: Lease, name: string) { this.guard(lease); try { await this.ff?.deleteFile(name); } catch { /* already gone */ } }

  /** Stops the engine. Only the CURRENT owner (passing its lease) may do this, which is how the owner is cancelled promptly; anyone else (no lease, a foreign or a stale one) is refused and changes nothing. */
  async terminate(lease: Lease) {
    this.guard(lease);
    this.forceTerminate();
  }
  /** Unconditional shutdown, for the engine's own cleanup paths (teardownIfIdle after its own check, dispose). Never exposed as a way for a caller to evict an owner. */
  private forceTerminate() {
    this.gen++;                                  // a load() still in flight will notice and drop its instance
    this.pending?.terminate(); this.pending = null;
    this.ff?.terminate();
    this.ff = null; this.inputName = null; this.inputFile = null; this.loading = null;
  }

  /** The HOST (the editor that created this engine) is going away. Without an argument this is the host's unconditional capability: it stops the engine, removes whoever owns it (their lease becomes
   *  "cancelled" and can do nothing) and frees ownership, so a stale release can never leave the engine permanently busy. A load that is started AFTERWARDS needs a lease from a new acquire(), so a late
   *  caller cannot bring a disposed engine back; a new editor session simply acquires and loads a fresh one.
   *  With a lease it means "dispose only if I still own it": a foreign lease is refused (engine_busy), a stale one is ignored, so a leftover handle can never take down a newer operation. */
  async dispose(lease?: Lease) {
    if (lease !== undefined) {
      if (this.owner && lease !== this.owner) throw new VideoError("engine_busy", `The video engine is busy (${this.ownerOp}). Wait for it to finish or cancel it, then try again.`);
      if (!this.owner) return;
    }
    this.forceTerminate();
    if (this.owner) this.evicted.add(this.owner);
    this.owner = null; this.ownerOp = null;
  }

  async export(file: File, info: VideoInfo, srcHeight: number, settings: VideoSettings, opts: { onProgress?: Progress; signal?: AbortSignal; onDownload?: Progress } = {}): Promise<VideoExportResult> {
    const t0 = performance.now();
    const prof = videoProfile();
    if (file.size > prof.maxFileBytes) throw new VideoError("too_large", `This video is ${(file.size / MB).toFixed(1)} MB. ${prof.mobile ? "On a phone" : "In the browser"} the limit for editing is ${prof.maxFileBytes / MB} MB.`);
    const segs = validateSegments(settings.segments, info.duration);
    const total = segs.reduce((n, s) => n + (s.end - s.start), 0);
    if (opts.signal?.aborted) throw new VideoError("cancelled", "Cancelled.");
    const release = this.acquire("export");   // after every check that needs no engine, so a refusal never touches it
    let unwatch = () => {};
    try { unwatch = this.watch(release, opts.signal); return await this.runExport(release, file, info, srcHeight, settings, opts, segs, total, t0); }
    catch (e) { if (this.wasCancelled(release, opts.signal) && !(e instanceof VideoError && e.code === "cancelled")) throw new VideoError("cancelled", "Cancelled."); throw e; }
    finally { unwatch(); release(); }
  }

  private async runExport(lease: Lease, file: File, info: VideoInfo, srcHeight: number, settings: VideoSettings, opts: { onProgress?: Progress; signal?: AbortSignal; onDownload?: Progress }, segs: Segment[], total: number, t0: number): Promise<VideoExportResult> {
    await this.load(opts.onDownload, lease);
    const ext = (file.name.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp4";
    const inName = `input.${ext}`;
    await this.put(lease, file, inName);
    const ff = this.instanceFor(lease);
    const temp: string[] = [];
    const hasAudio = info.hasAudio && !settings.removeAudio;
    const preset = QUALITY[settings.quality];
    const crf = Math.min(36, Math.max(16, Math.round(settings.crf ?? preset.crf)));
    const scale = settings.maxHeight > 0 && srcHeight > settings.maxHeight ? settings.maxHeight : 0;
    const wantsCopy = settings.trimMode === "fast" && segs.length === 1 && !scale && settings.quality === "high" && settings.crf === undefined
      && (info.vcodec === "h264" || info.vcodec === "hevc") && (!info.acodec || info.acodec === "aac" || info.acodec === "mp3");

    let done = 0;
    this.onLogLine = (line) => {
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
      if (m) opts.onProgress?.(Math.min(0.98, (done + timeToSec(m[1], m[2], m[3])) / total));
    };
    this.log = [];
    const run = async (args: string[]) => {
      const code = await this.execOn(ff, args);
      if (code !== 0) throw explainFailure(this.log.join("\n"));
    };

    try {
      opts.onProgress?.(0);
      if (wantsCopy) {
        const s = segs[0];
        await run(["-hide_banner", "-ss", fmt(s.start), "-i", inName, "-t", fmt(s.end - s.start), ...(hasAudio ? [] : ["-an"]), "-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", "out.mp4"]);
        temp.push("out.mp4");
      } else {
        const vf = scale ? ["-vf", `scale=-2:${scale}`] : [];
        const enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf), "-pix_fmt", "yuv420p", ...vf,
          ...(hasAudio ? ["-c:a", "aac", "-b:a", `${preset.audioK}k`, "-ac", "2"] : ["-an"]), "-movflags", "+faststart"];
        const target = segs.length === 1 ? "out.mp4" : null;
        for (let i = 0; i < segs.length; i++) {
          const s = segs[i];
          const outName = target ?? `seg${i}.mp4`;
          await run(["-hide_banner", "-ss", fmt(s.start), "-i", inName, "-t", fmt(s.end - s.start), ...enc, outName]);
          temp.push(outName);
          done += s.end - s.start;
        }
        if (!target) {
          await this.call(ff, () => ff.writeFile("list.txt", segs.map((_, i) => `file 'seg${i}.mp4'`).join("\n")));
          temp.push("list.txt");
          await run(["-hide_banner", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "-movflags", "+faststart", "out.mp4"]);
          temp.push("out.mp4");
        }
      }
      const data = (await this.call(ff, () => ff.readFile("out.mp4"))) as Uint8Array;
      if (!data || data.byteLength < 1024) throw new VideoError("failed", "The exported video was empty. Please try again with different settings.");
      const blob = new Blob([data.slice().buffer], { type: "video/mp4" });
      opts.onProgress?.(1);
      return { blob, ext: "mp4", mime: "video/mp4", ms: Math.round(performance.now() - t0), mode: wantsCopy ? "copy" : "reencode", durationExpected: total };
    } catch (e) {
      if (this.wasCancelled(lease, opts.signal)) throw new VideoError("cancelled", "Cancelled.");
      if (e instanceof VideoError) throw e;
      throw explainFailure(this.log.join("\n"), e);
    } finally {
      if (this.owner === lease) this.onLogLine = null;      // never clear a NEWER operation's log callback
      if (this.ff === ff) { for (const t of temp) { try { await ff.deleteFile(t); } catch { /* ignore */ } } }   // only our own instance, never a newer operation's files
    }
  }

  /** Single frame via ffmpeg (fallback for videos the browser itself cannot decode). Cancellable: aborting stops the engine (only this operation's own instance) and rejects with "cancelled". */
  async frameToJpeg(file: File, info: VideoInfo, time: number, opts: { onDownload?: Progress; signal?: AbortSignal } = {}): Promise<Blob> {
    if (opts.signal?.aborted) throw new VideoError("cancelled", "Cancelled.");
    const release = this.acquire("frame capture");
    let unwatch = () => {};
    try {
      unwatch = this.watch(release, opts.signal);
      await this.load(opts.onDownload, release);
      const ext = (file.name.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp4";
      await this.put(release, file, `input.${ext}`);
      this.log = [];
      const t = Math.min(Math.max(0, time), Math.max(0, info.duration - 0.05));
      const ff = this.instanceFor(release);
      const code = await this.execOn(ff, ["-hide_banner", "-ss", fmt(t), "-i", `input.${ext}`, "-frames:v", "1", "-q:v", "2", "thumb.jpg"]);
      if (code !== 0) throw explainFailure(this.log.join("\n"));
      let data: Uint8Array;
      try { data = (await this.call(ff, () => ff.readFile("thumb.jpg"))) as Uint8Array; } catch (e) { throw e instanceof VideoError ? e : explainFailure(this.log.join("\n"), e); }   // like runExport: never a raw error
      try { await ff.deleteFile("thumb.jpg"); } catch { /* ignore */ }
      return new Blob([data.slice().buffer], { type: "image/jpeg" });
    } catch (e) { if (this.wasCancelled(release, opts.signal)) throw new VideoError("cancelled", "Cancelled."); throw e; }
    finally { unwatch(); release(); }
  }
}

async function prefetchWithProgress(url: string, onProgress?: Progress) {
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body || !onProgress) { await res.arrayBuffer(); onProgress?.(1); return; }
  const reader = res.body.getReader();
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (total) onProgress(Math.min(1, got / total));
  }
  onProgress(1);
}

// ───────────────────────── thumbnails (no engine needed) ─────────────────────────

/** Whether the browser can actually play this video (needed for the preview player and frame capture). */
export function loadVideoElement(src: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.preload = "auto"; v.muted = true; v.playsInline = true;
    const fail = () => reject(new VideoError("unsupported", "Your browser can't play this video, so it can't be previewed. Try an MP4 (H.264) file."));
    v.onerror = fail;
    v.onloadedmetadata = () => resolve(v);
    v.src = src;
  });
}

export async function captureFrame(video: HTMLVideoElement, time: number, mime: "image/jpeg" | "image/png" = "image/jpeg", quality = 0.92): Promise<Blob> {
  const t = Math.min(Math.max(0, time), Math.max(0, (video.duration || 0) - 0.05));
  if (Math.abs(video.currentTime - t) > 0.001 || video.readyState < 2) {
    await new Promise<void>((resolve, reject) => {
      const done = () => { video.removeEventListener("seeked", done); video.removeEventListener("error", bad); resolve(); };
      const bad = () => { video.removeEventListener("seeked", done); video.removeEventListener("error", bad); reject(new VideoError("failed", "Couldn't read that frame.")); };
      video.addEventListener("seeked", done); video.addEventListener("error", bad);
      video.currentTime = t;
    });
  }
  const c = document.createElement("canvas");
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext("2d")!.drawImage(video, 0, 0);
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, mime, quality));
  c.width = c.height = 0;
  if (!blob) throw new VideoError("memory", "Couldn't create the thumbnail (not enough memory).");
  return blob;
}

export const formatClock = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, "0")}`;
};
/** Accepts "83", "83.5", "1:23", "1:23.5" and "0:01:23". Returns null when not a time. */
export function parseClock(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const parts = t.split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + parseFloat(p), 0);
}

export function describeVideoOps(settings: VideoSettings, info: VideoInfo, out: { bytes: number; mode: string }): Record<string, unknown> {
  return {
    kind: "video",
    segments: settings.segments.map((s) => ({ start: +s.start.toFixed(3), end: +s.end.toFixed(3) })),
    quality: settings.quality, crf: settings.crf ?? QUALITY[settings.quality].crf,
    maxHeight: settings.maxHeight || null, removeAudio: settings.removeAudio, trimMode: out.mode,
    source: { duration: +info.duration.toFixed(2), width: info.width, height: info.height, vcodec: info.vcodec },
    outputBytes: out.bytes,
  };
}
