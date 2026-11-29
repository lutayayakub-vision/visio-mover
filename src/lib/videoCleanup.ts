/**
 * Video cleanup pipeline (Stage 2, milestone 4): removes an object from a short clip, in the browser, with no upload and no AI service.
 *
 *   1. refuse anything over the limits BEFORE doing work (length, frames, fps, size, region, memory, projected time);
 *   2. ffmpeg.wasm extracts only the working region as raw frames, ~2 s at a time (bounds the engine's in-memory filesystem);
 *   3. the tracker follows the object from the user's keyframes (worker). Anything it is unsure about stops the run;
 *   4. chunks (~2 s plus a few frames of context on each side) are reconstructed in a pool of workers (temporal median of the real
 *      background, see inpaint/temporal.ts). Every pixel outside the selection is checked to be identical to the input;
 *   5. each chunk is re-encoded by ffmpeg with the ORIGINAL picture underneath: only pixels inside the selection are overlaid;
 *   6. chunks are joined without re-encoding and the ORIGINAL audio stream is copied over untouched.
 *
 * The user's File is only read. A failure or cancel produces no result at all: nothing partial is returned or saved.
 * Cancel = one AbortSignal: every worker is terminated and the ffmpeg instance is torn down (a later run starts a fresh one).
 */
import { VideoEngine, VideoError, explainFailure, videoProfile, type VideoInfo, type VideoProfile } from "./videoEngine";
import { WorkerPool, PoolError } from "./inpaint/pool";
import type { CertTask, ReconTask, TrackTask, WorkerReply } from "./inpaint/temporalWorker";

const MB = 1024 * 1024;
export const CLEANUP_VIDEO_VERSION = 1;

export type CleanupVideoErrorCode =
  | "too_long" | "too_many_frames" | "fps_too_high" | "unknown_fps" | "resolution_too_high" | "file_too_large" | "region_invalid" | "region_too_large" | "region_clipped"
  | "too_many_keyframes" | "bad_input" | "would_be_too_slow" | "too_slow" | "output_too_large" | "tracking_unresolved" | "insufficient_background" | "unsupported_camera_motion" | "motion_unverified"
  | "frame_mismatch" | "unsupported" | "corrupt" | "memory" | "cancelled" | "failed" | "engine_busy";
export class VideoCleanupError extends Error {
  code: CleanupVideoErrorCode; details?: Record<string, unknown>;
  constructor(code: CleanupVideoErrorCode, message: string, details?: Record<string, unknown>) { super(message); this.name = "VideoCleanupError"; this.code = code; this.details = details; }
}

export type CleanupVideoLimits = {
  mobile: boolean; maxSeconds: number; maxFrames: number; maxFps: number; maxWidth: number; maxHeight: number; maxRegionPixels: number;
  rawBudgetBytes: number;      // region frames of the whole range held in memory (tracking needs them all)
  chunkBudgetBytes: number;    // frames in flight in the workers + patch handed to ffmpeg
  maxKeyframes: number; maxMinutes: number; maxFileBytes: number; bucketBytes: number; workers: number;
};
export function cleanupVideoLimits(profile: VideoProfile = videoProfile(), hardwareConcurrency = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2): CleanupVideoLimits {
  return profile.mobile
    ? { mobile: true, maxSeconds: 5, maxFrames: 150, maxFps: 30, maxWidth: 1280, maxHeight: 720, maxRegionPixels: 500_000, rawBudgetBytes: 72 * MB, chunkBudgetBytes: 40 * MB, maxKeyframes: 8, maxMinutes: 6, maxFileBytes: profile.maxFileBytes, bucketBytes: 50 * MB, workers: Math.max(1, Math.min(2, hardwareConcurrency - 1)) }
    : { mobile: false, maxSeconds: 10, maxFrames: 300, maxFps: 30, maxWidth: 1920, maxHeight: 1080, maxRegionPixels: 2_000_000, rawBudgetBytes: 240 * MB, chunkBudgetBytes: 120 * MB, maxKeyframes: 8, maxMinutes: 10, maxFileBytes: profile.maxFileBytes, bucketBytes: 50 * MB, workers: Math.max(1, Math.min(4, hardwareConcurrency - 1)) };
}

/** Rough time model, measured on real runs (see docs / tests/out/vc-m4-bench.json) and kept conservative on purpose. */
export const TIME_MODEL = { reconMsPerMpFrame: 1500, reconFixedMsPerFrame: 20, ffmpegMsPerMpFrame: 150, ffmpegFixedMsPerFrame: 25, startupMs: 2500, certMsPerFrame: 40, certExtractMsPerFrame: 12 };
export function estimateCleanupMs(frames: number, regionPixels: number, framePixels: number, workers: number): number {
  const recon = frames * (TIME_MODEL.reconMsPerMpFrame * regionPixels / 1e6 + TIME_MODEL.reconFixedMsPerFrame) / Math.max(1, Math.min(workers, 4));
  const ff = frames * (TIME_MODEL.ffmpegMsPerMpFrame * (framePixels + regionPixels) / 1e6 + TIME_MODEL.ffmpegFixedMsPerFrame);
  const cert = frames * (TIME_MODEL.certMsPerFrame + TIME_MODEL.certExtractMsPerFrame * framePixels / 1e6);
  return TIME_MODEL.startupMs + recon + ff + cert;
}

export type Region = { x: number; y: number; w: number; h: number };
export type KeyframeIn = { frame: number; mask?: Uint8Array; absent?: boolean };
export type CleanupVideoRequest = {
  /** working region in full-frame pixels; must contain the object on every frame of the range (rounded outwards to even numbers) */
  region: Region;
  /** frame numbers count from the start of the processed range; masks are full-frame sized (width*height), non-zero = object */
  keyframes: KeyframeIn[];
  range?: { startFrame: number; endFrame: number };   // endFrame exclusive; default: the whole clip
  crf?: number;                 // default 23
  maskMargin?: number;          // extra pixels around the tracked mask (default 4)
  allowSpatialFallback?: boolean; // default false: refuse when other frames do not show the background, or the camera motion cannot be aligned to the required precision (then the result is always marked degraded)
};
export type CleanupVideoProgress = { phase: "prepare" | "extract" | "track" | "clean" | "join"; fraction: number; label: string; etaSeconds: number | null };
export type CleanupVideoOptions = {
  signal?: AbortSignal; onProgress?: (p: CleanupVideoProgress) => void; profile?: VideoProfile; limits?: Partial<CleanupVideoLimits>; workerFactory?: () => Worker;
  debug?: {
    fail?: { phase: "extract" | "track" | "certify" | "clean" | "encode" | "join"; chunk?: number; kind: "oom" | "error" };
    onChunk?: (c: { chunk: number; start: number; end: number; before: Uint8Array[]; after: Uint8Array[]; masks: Uint8Array[]; w: number; h: number }) => void;
    delayMsPerChunk?: number; timeModelScale?: number; slowFloorMs?: number; chunkFrames?: number; noContainment?: boolean; clearanceExtra?: number; skipMotionCert?: boolean; onPool?: (pool: WorkerPool) => void;
  };
};
export type CleanupVideoResult = {
  blob: Blob; mime: "video/mp4"; ext: "mp4"; frames: number; fps: number; seconds: number; status: "ok" | "degraded";
  warnings: Array<{ code: string; message: string }>; editParams: Record<string, unknown>;
  stats: { estimateMs: number; ms: Record<string, number>; chunks: number; chunkFrames: number; contextFrames: number; workers: number; bytes: number; retriedChunks: number; peakRegionBytes: number };
};

// ───────────────────────── pre-flight ─────────────────────────
export const fpsRational = (fps: number): string => (Math.abs(fps - 29.97) < 0.01 ? "30000/1001" : Math.abs(fps - 23.976) < 0.01 ? "24000/1001" : Math.abs(fps - 59.94) < 0.01 ? "60000/1001" : String(Math.round(fps * 1000) / 1000));
const fpsNumber = (fps: number): number => { const r = fpsRational(fps); const [a, b] = r.split("/"); return b ? +a / +b : +a; };

/** Room that must remain between the object (plus its cleaned margin) and a border of the working area that lies inside the video. Calibrated (tests/video-cleanup-containment.test.mjs): with a 4 px margin the cleanup is clean from 3 px of room; the cleaned area (object + margin) must also stay off the border (margin + 1 = 5 px), which leaves 2 px of safety. */
export const CLEARANCE_EXTRA = 1;
export const clearanceFor = (margin: number) => margin + CLEARANCE_EXTRA;

/** the working area enlarged by what each side is short, plus a little slack, kept inside the video; null when no side can grow */
export function suggestRegion(region: Region, worst: { left: number; top: number; right: number; bottom: number }, W: number, H: number, slack = 4): Region | null {
  const x0 = Math.max(0, Math.floor((region.x - (worst.left ? worst.left + slack : 0)) / 2) * 2), y0 = Math.max(0, Math.floor((region.y - (worst.top ? worst.top + slack : 0)) / 2) * 2);
  const x1 = Math.min(W, Math.ceil((region.x + region.w + (worst.right ? worst.right + slack : 0)) / 2) * 2), y1 = Math.min(H, Math.ceil((region.y + region.h + (worst.bottom ? worst.bottom + slack : 0)) / 2) * 2);
  const r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  return r.w === region.w && r.h === region.h ? null : r;
}
const spanText = (ms: number) => (ms < 120_000 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : `${Math.round(ms / 60_000)} minutes`);
/** how sure the tracker is about the shortfall (see ContainmentReport): absent = treat every number as exact (old behaviour, e.g. the final safety net) */
export type ClearanceInfo = { needs: { left: number; top: number; right: number; bottom: number }; exact: boolean; marginal: boolean };
const frameRanges = (frames: number[]): string[] => {
  const ranges: string[] = []; let a = frames[0], b = a;
  for (const f of frames.slice(1).concat([Infinity])) { if (f === b + 1) { b = f; continue; } ranges.push(a === b ? `${a}` : `${a}–${b}`); a = f; b = f; }
  return ranges;
};
/** The final safety net (the cleaned area itself reaches an inner border although the containment check passed): the real geometry is NOT known here, so this says only what was measured
 *  (which frames, which sides) and gives no shortfall and no suggested area. */
export function safetyNetError(frames: number[], sides?: string[]): VideoCleanupError {
  const r = frameRanges(frames), where = `${frames.length} frame${frames.length > 1 ? "s" : ""} (${r.slice(0, 6).join(", ")}${r.length > 6 ? ", …" : ""})`;
  const at = sides?.length ? ` (touching the ${sides.join(" and ")} border)` : "";
  return new VideoCleanupError("region_clipped", `The area that would be cleaned reaches the border of the working area on ${where}${at}, so the result could not be guaranteed. How much more room is needed cannot be determined here. Enlarge the working area, or mark the object yourself on the frame where it is closest to the edge, and try again. Nothing was cleaned up or saved.`,
    { frames, safetyNet: true, ...(sides?.length ? { sides } : {}), suggestedRegion: null, suggestionFits: false });
}
/** The refusal for an object that comes too close to / crosses an inner edge of the working area, with a suggested larger area that is only called "fitting" when the real planner would accept it. */
export function clippedError(frames: number[], worst: { left: number; top: number; right: number; bottom: number }, region: Region, W: number, H: number, N: number, limits: CleanupVideoLimits, timeScale = 1, clear?: ClearanceInfo, extra?: string): VideoCleanupError {
  const sides = (["left", "top", "right", "bottom"] as const).filter((k) => worst[k] > 0);
  const needs = clear?.needs ?? worst, mixed = clear ? !clear.exact : false;   // mixed: some violating frames are only estimated (tracker), so a number from a keyframe is a lower bound
  const confirmed = sides.filter((k) => needs[k] > 0), within = sides.filter((k) => needs[k] === 0);
  const list = confirmed.map((k) => `${needs[k]} px at the ${k}`).join(", ");   // only ever exact keyframe shortfalls: tracked positions carry needs 0 and are never given a number
  const ranges = frameRanges(frames);
  const sug = suggestRegion(region, worst, W, H);
  const blocked = sug ? checkRegionLimits(sug, N, W * H, limits, timeScale) : null;   // the very check planCleanup applies when the suggestion is used
  const fits = !!sug && !blocked;
  const how = sug && fits ? `Enlarge the working area to x ${sug.x}, y ${sug.y}, ${sug.w}×${sug.h} px (suggested), or correct the selection.`
    : sug && blocked?.code === "would_be_too_slow" ? `The working area would have to grow to ${sug.w}×${sug.h} px, but cleaning that would take about ${spanText((blocked.details as { estimateMs: number }).estimateMs)} on this device (the limit is ${spanText(limits.maxMinutes * 60_000)}). Trim the clip to the part where the object stays inside, or select a smaller part of the scene.`
    : sug ? `The working area would have to grow to ${sug.w}×${sug.h} px, which is more than this device can handle for ${N} frames. Trim the clip to the part where the object stays inside, or select a smaller part of the scene.`
    : "The object leaves the video there: correct the selection or choose a shorter part of the clip.";
  const where = `${frames.length} frame${frames.length > 1 ? "s" : ""} (${ranges.slice(0, 6).join(", ")}${ranges.length > 6 ? ", …" : ""})`;
  const body = confirmed.length === 0
    // every violating position is an estimate: say that it cannot be confirmed, never a pixel count
    ? `The whole object must stay inside the working area with a safety margin, but on ${where} the object's position near the working-area boundary (${within.join(" and ")}) cannot be confirmed: the tracker only estimates it, and that is not reliable enough to say how much room is missing. ${how} Or add a keyframe at the closest frame: mark the object yourself on the frame where it is closest to that edge; a marked frame is exact.`
    : `The whole object must stay inside the working area, but on ${where} it comes too close to or crosses the edge: where you marked it, it needs ${mixed ? "at least " : ""}${list} more room${within.length ? ` (near the ${within.join(" and ")} edge its position cannot be confirmed)` : ""}${mixed ? `. On other frames its position is only estimated by the tracker and cannot be confirmed` : ""}. ${how}`;
  return new VideoCleanupError("region_clipped", `${body}${extra ? " " + extra : ""} Nothing was cleaned up or saved.`,
    { frames, worst, needs, exact: clear?.exact ?? true, marginal: clear?.marginal ?? false, suggestedRegion: sug, suggestionFits: fits, suggestionBlocked: blocked ? { code: blocked.code, ...(blocked.details ?? {}) } : null });
}

export function normalizeRegion(r: Region, W: number, H: number): Region {
  if (![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.w <= 0 || r.h <= 0) throw new VideoCleanupError("region_invalid", "Choose a working area around the object (it has no size).");
  const x0 = Math.max(0, Math.floor(r.x / 2) * 2), y0 = Math.max(0, Math.floor(r.y / 2) * 2);
  const x1 = Math.min(W, Math.ceil((r.x + r.w) / 2) * 2), y1 = Math.min(H, Math.ceil((r.y + r.h) / 2) * 2);
  if (x1 - x0 < 16 || y1 - y0 < 16) throw new VideoCleanupError("region_invalid", "The working area is too small or outside the video. Make it at least 16×16 pixels and inside the picture.");
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * The refusals that depend on the working area (pixels, memory, projected time), in ONE place. planCleanup uses it for the area the user chose and the
 * region suggestion uses it for the area it proposes, so a suggestion is never labelled as fitting when running it would be refused.
 */
export function checkRegionLimits(region: Region, frames: number, framePixels: number, limits: CleanupVideoLimits, timeScale = 1): VideoCleanupError | null {
  const rp = region.w * region.h, rawLimit = Math.floor(limits.rawBudgetBytes / (frames * 3));
  if (rp > limits.maxRegionPixels) return new VideoCleanupError("region_too_large", `The working area is ${(rp / 1e6).toFixed(2)} megapixels; the limit is ${(limits.maxRegionPixels / 1e6).toFixed(1)}. Make it smaller (just around where the object moves).`, { pixels: rp, max: limits.maxRegionPixels });
  if (rp > rawLimit) return new VideoCleanupError("region_too_large", `For ${frames} frames the working area can be at most ${(rawLimit / 1e6).toFixed(2)} megapixels on this device (it is ${(rp / 1e6).toFixed(2)}). Make it smaller or trim the clip.`, { pixels: rp, max: rawLimit });
  const estimateMs = estimateCleanupMs(frames, rp, framePixels, limits.workers) * timeScale;
  if (estimateMs > limits.maxMinutes * 60_000) return new VideoCleanupError("would_be_too_slow", `This would take about ${Math.round(estimateMs / 60_000)} minutes on this device (the limit is ${limits.maxMinutes}). Use a shorter clip or a smaller working area.`, { estimateMs, maxMs: limits.maxMinutes * 60_000 });
  return null;
}

export type Plan = { frames: number; startFrame: number; fps: number; fpsExpr: string; seconds: number; region: Region; limits: CleanupVideoLimits; estimateMs: number };
/** Every up-front refusal. Throws VideoCleanupError with a specific, actionable message; returns the plan when all limits are met. */
export function planCleanup(file: { size: number }, info: VideoInfo, req: CleanupVideoRequest, limits: CleanupVideoLimits, timeScale = 1): Plan {
  const who = limits.mobile ? "On this device" : "In the browser";
  if (file.size > limits.maxFileBytes) throw new VideoCleanupError("file_too_large", `This video is ${(file.size / MB).toFixed(1)} MB. ${who} the limit for editing is ${limits.maxFileBytes / MB} MB.`);
  if (!info.fps || !isFinite(info.fps)) throw new VideoCleanupError("unknown_fps", "The frame rate of this video couldn't be read, so object removal can't be planned. Re-save it as a standard MP4 (H.264) and try again.");
  if (info.fps > limits.maxFps + 0.01) throw new VideoCleanupError("fps_too_high", `This video runs at ${info.fps} frames per second. Object removal supports up to ${limits.maxFps}. Convert it to ${limits.maxFps} fps or lower first.`);
  if (info.width > limits.maxWidth || info.height > limits.maxHeight) throw new VideoCleanupError("resolution_too_high", `This video is ${info.width}×${info.height}. ${who} object removal supports up to ${limits.maxWidth}×${limits.maxHeight}. Lower the resolution first.`);
  const total = Math.max(1, Math.ceil(info.duration * info.fps - 0.001));
  const start = req.range?.startFrame ?? 0, end = req.range?.endFrame ?? total;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || (req.range && end > total)) throw new VideoCleanupError("bad_input", `The chosen range (frames ${start}–${end}) isn't inside the video (${total} frames).`);
  const frames = end - start, seconds = frames / fpsNumber(info.fps);
  if (seconds > limits.maxSeconds + 0.001) throw new VideoCleanupError("too_long", `The selected part is ${seconds.toFixed(1)} seconds. ${who} object removal supports up to ${limits.maxSeconds} seconds at a time. Trim it first.`, { seconds, max: limits.maxSeconds });
  if (frames > limits.maxFrames) throw new VideoCleanupError("too_many_frames", `The selected part has ${frames} frames; the limit is ${limits.maxFrames}. Trim it first.`, { frames, max: limits.maxFrames });
  if (req.keyframes.length === 0) throw new VideoCleanupError("bad_input", "Mark the object on at least one frame first.");
  if (req.keyframes.length > limits.maxKeyframes) throw new VideoCleanupError("too_many_keyframes", `${req.keyframes.length} manual keyframes were given; the limit is ${limits.maxKeyframes}. Use fewer, or split the clip.`);
  const region = normalizeRegion(req.region, info.width, info.height);
  const refused = checkRegionLimits(region, frames, info.width * info.height, limits, timeScale);
  if (refused) throw refused;
  const estimateMs = estimateCleanupMs(frames, region.w * region.h, info.width * info.height, limits.workers) * timeScale;
  return { frames, startFrame: start, fps: fpsNumber(info.fps), fpsExpr: fpsRational(info.fps), seconds, region, limits, estimateMs };
}

export type ChunkPlan = { chunkFrames: number; context: number; concurrency: number; chunks: Array<[number, number]> };
/** ~2 s chunks, shortened when the working region is big so the frames in flight stay inside the memory budget. */
export function planChunks(frames: number, regionPixels: number, limits: CleanupVideoLimits, fps: number): ChunkPlan {
  const perFrame = regionPixels * 4;
  let concurrency = Math.max(1, Math.min(limits.workers, Math.ceil(frames / 15)));
  for (;;) {
    const budgetFrames = Math.floor(limits.chunkBudgetBytes / concurrency / perFrame);
    const context = Math.max(2, Math.min(15, Math.floor(budgetFrames / 4)));
    const chunkFrames = Math.min(Math.round(2 * fps), budgetFrames - 2 * context);
    if (chunkFrames >= 4 || concurrency === 1) {
      const cf = Math.max(1, chunkFrames), chunks: Array<[number, number]> = [];
      for (let s = 0; s < frames; s += cf) chunks.push([s, Math.min(frames, s + cf) - 1]);
      return { chunkFrames: cf, context, concurrency, chunks };
    }
    concurrency--;
  }
}

function mapError(e: unknown, signal?: AbortSignal): VideoCleanupError {
  if (signal?.aborted) return new VideoCleanupError("cancelled", "Cancelled. Nothing was changed.");
  if (e instanceof VideoCleanupError) return e;
  if (e instanceof PoolError) {
    if (e.code === "cancelled") return new VideoCleanupError("cancelled", "Cancelled. Nothing was changed.");
    if (e.code === "region_clipped") return new VideoCleanupError("region_clipped", e.message, e.details as Record<string, unknown>);
    if (e.code === "unresolved_tracking") return new VideoCleanupError("tracking_unresolved", e.message, e.details as Record<string, unknown>);
    if (e.code === "insufficient_background") return new VideoCleanupError("insufficient_background", e.message, e.details as Record<string, unknown>);
    if (e.code === "memory") return new VideoCleanupError("memory", e.message);
    if (e.code === "bad_input") return new VideoCleanupError("bad_input", e.message);
    return new VideoCleanupError("failed", e.message || "Object removal failed. Nothing was changed.");
  }
  if (e instanceof VideoError) return new VideoCleanupError(e.code === "cancelled" ? "cancelled" : e.code === "corrupt" || e.code === "unsupported" || e.code === "memory" ? e.code : "failed", e.message);
  if (e instanceof RangeError || /out of memory|allocation failed/i.test((e as Error)?.message ?? "")) return new VideoCleanupError("memory", "This device ran out of memory. Try a shorter clip or a smaller working area, and close other tabs. Nothing was changed.");
  return new VideoCleanupError("failed", "Object removal failed unexpectedly. Nothing was changed.");
}

type Color = { matrix: "bt601" | "bt709"; range: "tv" | "pc" };
function readColor(log: string): Color {
  const m = /Video: [^\n]*?, (yuvj?4\d\dp\w*|nv12|p010\w*|gray\w*|rgb\w*|bgr\w*)(?:\(([^)]*)\))?[,\s]/.exec(log);
  if (!m) throw new VideoCleanupError("unsupported", "This video's pixel format couldn't be read.");
  const fmt = m[1], tags = m[2] ?? "";
  if (!/^yuvj?420p$/.test(fmt)) throw new VideoCleanupError("unsupported", `This video uses ${fmt}. Object removal supports standard 8-bit 4:2:0 video (typical MP4/H.264 from phones and cameras).`);
  if (/bt2020|smpte2084|arib/.test(tags)) throw new VideoCleanupError("unsupported", "HDR video isn't supported for object removal. Convert it to standard video first.");
  return { matrix: /bt709/.test(tags) ? "bt709" : "bt601", range: /\bpc\b/.test(tags) || fmt === "yuvj420p" ? "pc" : "tv" };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keyOf = (mask: Uint8Array, W: number, r: Region): Uint8Array => { const o = new Uint8Array(r.w * r.h); for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) o[y * r.w + x] = mask[(y + r.y) * W + x + r.x] ? 1 : 0; return o; };


const CAUSE_TEXT: Record<string, string> = {
  zoom: "The camera zooms", rotation: "The camera rotates", zoom_rotation: "The camera zooms and rotates", parallax: "Parts of the scene move by different amounts (parallax or a changing perspective)",
  fractional_pan: "The camera pans by a fraction of a pixel per frame",
};
type CertOut = Extract<WorkerReply, { type: "done"; kind: "certify" }>["cert"];
/** absolute (processed-range) frames of the longest part of the clip whose motion is verified; the caller must ask the user before cleaning it */
function motionError(c: CertOut, startFrame: number, N: number): VideoCleanupError {
  const sug = c.safeRange && c.safeRange.end - c.safeRange.start + 1 < N ? { startFrame: startFrame + c.safeRange.start, endFrame: startFrame + c.safeRange.end + 1 } : null;
  const hint = sug ? ` The longest part that can be cleaned reliably is frames ${sug.startFrame}–${sug.endFrame - 1} (${sug.endFrame - sug.startFrame} frames). Choose that range yourself to clean it; nothing was shortened automatically.` : " No part of this clip is steady enough. You can allow a lower-quality fill from the surroundings instead.";
  if (c.cause === "unmeasurable") return new VideoCleanupError("motion_unverified", `The camera motion in this clip could not be measured reliably, so the quality of the cleanup cannot be guaranteed.${hint} Nothing was cleaned up or saved.`, { cause: c.cause, suggestedRange: sug });
  return new VideoCleanupError("unsupported_camera_motion", `${CAUSE_TEXT[c.cause] ?? "The camera motion is not a simple pan"}${c.cause === "fractional_pan" ? ` (about ${c.panSpeed.toFixed(2)} px per frame)` : ` (the background moves ${c.spread.toFixed(1)} px unevenly, ${c.drift.toFixed(1)} px off a plain pan)`}. Taking the background from other frames would leave visible errors, so the clip was not cleaned.${hint} Nothing was cleaned up or saved.`,
    { cause: c.cause, spread: c.spread, drift: c.drift, panSpeed: c.panSpeed, suggestedRange: sug });
}

// ───────────────────────── the pipeline ─────────────────────────
type Preflight = { plan: Plan; region: Region; frames: number; startFrame: number; fps: number; fpsExpr: string; W: number; rp: number; crf: number; margin: number; kfs: Array<{ frame: number; mask: Uint8Array | null; absent: boolean }> };
/** Everything that can be refused before an engine is needed: limits, region, keyframes. Throws VideoCleanupError; has no side effects. */
function preflight(file: { size: number }, info: VideoInfo, req: CleanupVideoRequest, limits: CleanupVideoLimits, timeScale: number, signal?: AbortSignal): Preflight {
  const plan = planCleanup(file, info, req, limits, timeScale); // throws on any limit
  const { region, frames: N, startFrame, fps, fpsExpr } = plan;
  const W = info.width, rp = region.w * region.h, crf = Math.min(36, Math.max(16, Math.round(req.crf ?? 23))), margin = Math.max(0, Math.min(12, Math.round(req.maskMargin ?? 4)));
  if (signal?.aborted) throw new VideoCleanupError("cancelled", "Cancelled. Nothing was changed.");

  // keyframes → region-sized masks (the selection must lie inside the working region)
  const kfs: Preflight["kfs"] = req.keyframes.map((k) => {
    if (!Number.isInteger(k.frame) || k.frame < 0 || k.frame >= N) throw new VideoCleanupError("bad_input", `Keyframe ${k.frame} is outside the processed range (0–${N - 1}).`);
    if (k.absent) return { frame: k.frame, mask: null as Uint8Array | null, absent: true };
    if (!k.mask || k.mask.length !== W * info.height) throw new VideoCleanupError("bad_input", `The selection on frame ${k.frame} doesn't match the video size.`);
    let outside = 0; for (let y = 0; y < info.height; y++) { const inY = y >= region.y && y < region.y + region.h; for (let x = 0; x < W; x++) if (k.mask[y * W + x] && !(inY && x >= region.x && x < region.x + region.w)) outside++; }
    if (outside) throw new VideoCleanupError("region_invalid", `${outside} selected pixels on frame ${k.frame} are outside the working area. Enlarge the working area so it includes the whole object.`);
    return { frame: k.frame, mask: keyOf(k.mask, W, region), absent: false };
  });
  return { plan, region, frames: N, startFrame, fps, fpsExpr, W, rp, crf, margin, kfs };
}

export async function cleanupVideo(engine: VideoEngine, file: File, info: VideoInfo, req: CleanupVideoRequest, opts: CleanupVideoOptions = {}): Promise<CleanupVideoResult> {
  const T0 = performance.now(), ms: Record<string, number> = {};
  const limits: CleanupVideoLimits = { ...cleanupVideoLimits(opts.profile), ...opts.limits };
  const dbg = opts.debug, signal = opts.signal;
  // every refusal that needs no engine comes first; it frees an idle engine left by an earlier operation but never touches one that is in use
  let pre: Preflight;
  try { pre = preflight(file, info, req, limits, dbg?.timeModelScale ?? 1, signal); } catch (e) { engine.teardownIfIdle(); throw e; }
  const { plan, region, frames: N, startFrame, fps, fpsExpr, W, rp, crf, margin, kfs } = pre;

  const progress = (phase: CleanupVideoProgress["phase"], fraction: number, label: string, eta: number | null = null) => opts.onProgress?.({ phase, fraction: Math.min(1, Math.max(0, fraction)), label, etaSeconds: eta });
  // exclusive ownership of the engine: if another operation has it we refuse at once, touching nothing (no listener, no pool, no files)
  let release: () => void;
  try { release = engine.acquire("object removal"); }
  catch (e) { throw e instanceof VideoError && e.code === "engine_busy" ? new VideoCleanupError("engine_busy", e.message, { operation: engine.operation }) : e; }
  let pool: WorkerPool;
  try { pool = new WorkerPool(opts.workerFactory ?? (() => new Worker(new URL("./inpaint/temporalWorker.ts", import.meta.url), { type: "module" })), limits.workers); }
  catch (e) { release(); throw mapError(e, signal); }
  const temp = new Set<string>();
  const abort = () => { pool.terminateAll(); engine.terminate(release).catch(() => { /* already finished: a later owner must not be cancelled by this late abort */ }); };
  signal?.addEventListener("abort", abort, { once: true });
  const check = () => { if (signal?.aborted) throw new VideoCleanupError("cancelled", "Cancelled. Nothing was changed."); };
  const fail = (phase: string, chunk?: number) => {
    const f = dbg?.fail; if (f && f.phase === phase && (f.chunk === undefined || f.chunk === chunk)) { if (f.kind === "oom") throw new RangeError("simulated out of memory"); throw new Error("simulated failure"); }
  };
  let retried = 0, peakRegion = 0;

  try {
    dbg?.onPool?.(pool); check();     // an abort that arrived before the listener existed is honoured here
    // ── prepare: engine, input, colour handling
    progress("prepare", 0, "Starting the video engine");
    await engine.load(undefined, release);
    const inName = await engine.useInput(release, file); check();
    const probe = await engine.exec(release, ["-hide_banner", "-i", inName]);
    const color = readColor(probe.log);
    ms.prepare = performance.now() - T0;

    // ── extract the region, a couple of seconds at a time
    const t1 = performance.now();
    const frames: Uint8Array[] = [];
    const perExtract = Math.max(1, Math.min(Math.round(2 * fps), Math.floor((120 * MB) / (rp * 3))));
    const fb = rp * 3;
    for (let a = 0; a < N; a += perExtract) {
      check(); fail("extract", a / perExtract);
      const n = Math.min(perExtract, N - a), ss = Math.max(0, (startFrame + a - 0.5) / fps);
      const r = await engine.exec(release, ["-hide_banner", "-ss", ss.toFixed(6), "-i", inName, "-frames:v", String(n), "-an", "-vsync", "0",
        "-vf", `crop=${region.w}:${region.h}:${region.x}:${region.y},scale=in_color_matrix=${color.matrix}:in_range=${color.range},format=rgb24`, "-f", "rawvideo", "reg.rgb"]);
      temp.add("reg.rgb");
      if (r.code !== 0) throw explainFailure(r.log);
      const raw = await engine.readBytes(release, "reg.rgb"); await engine.removeFile(release, "reg.rgb");
      const got = Math.floor(raw.byteLength / fb);
      if (got !== n) throw new VideoCleanupError("frame_mismatch", `The video returned ${got} of ${n} expected frames at ${(startFrame + a) / fps >= 0 ? ((startFrame + a) / fps).toFixed(2) : 0} s. It may have a variable frame rate or be damaged; re-save it as a standard constant-frame-rate MP4.`);
      for (let i = 0; i < n; i++) frames.push(raw.subarray(i * fb, (i + 1) * fb));
      peakRegion = Math.max(peakRegion, frames.length * fb);
      progress("extract", 0.15 * (a + n) / N, "Reading the video");
    }
    ms.extract = performance.now() - t1;

    // ── track (worker)
    check(); fail("track");
    const t2 = performance.now();
    const edges = dbg?.noContainment ? { left: false, top: false, right: false, bottom: false } : { left: region.x > 0, top: region.y > 0, right: region.x + region.w < W, bottom: region.y + region.h < info.height };
    const trackMsg: TrackTask = { kind: "track", w: region.w, h: region.h, frames: frames.map((f) => f.slice().buffer as ArrayBuffer), margin, edges, clearance: margin + (dbg?.clearanceExtra ?? CLEARANCE_EXTRA),
      keyframes: kfs.map((k) => ({ frame: k.frame, mask: k.mask ? (k.mask.slice().buffer as ArrayBuffer) : null, absent: k.absent })) };
    let tr: Extract<WorkerReply, { type: "done"; kind: "track" }>;
    try { tr = await pool.run<Extract<WorkerReply, { type: "done"; kind: "track" }>>(trackMsg, [...trackMsg.frames, ...trackMsg.keyframes.map((k) => k.mask).filter((b): b is ArrayBuffer => !!b)], (f) => progress("track", 0.15 + 0.05 * f, "Following the object")); } catch (e) {
      if (e instanceof PoolError && e.code === "region_clipped") { const d0 = e.details as { frames: number[]; safetyNet?: boolean; sides?: string[]; needs?: unknown }; if (d0.safetyNet || !d0.needs) throw safetyNetError(d0.frames, d0.sides); const d = e.details as { frames: number[]; worst: { left: number; top: number; right: number; bottom: number } } & Partial<ClearanceInfo>; throw clippedError(d.frames, d.worst, region, W, info.height, N, limits, dbg?.timeModelScale ?? 1, { needs: d.needs!, exact: d.exact ?? true, marginal: d.marginal ?? false }); }
      throw e;
    }
    const masks = tr.masks.map((b) => new Uint8Array(b));
    ms.track = performance.now() - t2;
    const warnings: Array<{ code: string; message: string }> = [...tr.warnings];

    // ── motion certificate: can the other frames really supply the background? (low-resolution look at the whole scene)
    let spatialOnly = false, motionInfo: Record<string, unknown> = { checked: false };
    if (!dbg?.skipMotionCert) {
      check(); fail("certify");
      const t2c = performance.now(), Hh = info.height, LW = Math.min(W, 320), LH = Math.max(2, Math.round((Hh * LW / W) / 2) * 2), S = W / LW;
      const lowFrames: ArrayBuffer[] = [], lowBytes = LW * LH;
      const perLow = Math.max(1, Math.min(Math.round(4 * fps), Math.floor((120 * MB) / (W * Hh * 3))));
      for (let a = 0; a < N; a += perLow) {
        check();
        const n = Math.min(perLow, N - a), ss = Math.max(0, (startFrame + a - 0.5) / fps);
        const r = await engine.exec(release, ["-hide_banner", "-ss", ss.toFixed(6), "-i", inName, "-frames:v", String(n), "-an", "-vsync", "0",
          "-vf", `scale=${LW}:${LH}:flags=area:in_color_matrix=${color.matrix}:in_range=${color.range},format=gray`, "-f", "rawvideo", "low.gray"]);
        temp.add("low.gray");
        if (r.code !== 0) throw explainFailure(r.log);
        const raw = await engine.readBytes(release, "low.gray"); await engine.removeFile(release, "low.gray");
        if (Math.floor(raw.byteLength / lowBytes) !== n) throw new VideoCleanupError("frame_mismatch", "The video returned an unexpected number of frames while its motion was being checked. It may have a variable frame rate or be damaged.");
        for (let i = 0; i < n; i++) lowFrames.push(raw.slice(i * lowBytes, (i + 1) * lowBytes).buffer as ArrayBuffer);
        progress("track", 0.2 + 0.03 * (a + n) / N, "Checking the camera motion");
      }
      const lowMasks = masks.map((m) => { const o = new Uint8Array(lowBytes); for (let y = 0; y < region.h; y++) for (let x = 0; x < region.w; x++) if (m[y * region.w + x]) { const lx = Math.min(LW - 1, Math.floor((x + region.x) / S)), ly = Math.min(LH - 1, Math.floor((y + region.y) / S)); o[ly * LW + lx] = 1; } return o.buffer as ArrayBuffer; });
      const certMsg: CertTask = { kind: "certify", w: LW, h: LH, scale: S, fps, frames: lowFrames, masks: lowMasks };
      const cr = await pool.run<Extract<WorkerReply, { type: "done"; kind: "certify" }>>(certMsg, [...lowFrames, ...lowMasks], (f) => progress("track", 0.23 + 0.02 * f, "Checking the camera motion"));
      const c = cr.cert;
      ms.certify = performance.now() - t2c;
      motionInfo = { checked: true, ok: c.ok, cause: c.cause, spread: +c.spread.toFixed(2), drift: +c.drift.toFixed(2), analysisWidth: LW, ms: Math.round(ms.certify) };
      if (!c.ok) {
        if (!req.allowSpatialFallback) throw motionError(c, startFrame, N);
        spatialOnly = true;
        warnings.push({ code: "unsupported_motion_fallback", message: `${c.cause === "unmeasurable" ? "The camera motion could not be verified" : (CAUSE_TEXT[c.cause] ?? "The camera motion is not a simple pan")}, so the background was filled in from the surrounding picture of each frame instead of from other frames. This is a lower-quality result and may flicker or show smearing.` });
      }
    }

    // ── clean + encode chunk by chunk
    const t3 = performance.now();
    const cp = planChunks(N, rp, limits, fps);
    if (opts.debug?.chunkFrames) { const cf = opts.debug.chunkFrames; cp.chunkFrames = cf; cp.chunks = []; for (let s0 = 0; s0 < N; s0 += cf) cp.chunks.push([s0, Math.min(N, s0 + cf) - 1]); }
    const patchBytes = rp * 4;
    const dispatch = (k: number, ctxFrames: number) => {
      const [cs, ce] = cp.chunks[k], lo = Math.max(0, cs - ctxFrames), hi = Math.min(N - 1, ce + ctxFrames);
      const fr = frames.slice(lo, hi + 1).map((f) => f.slice().buffer as ArrayBuffer), mk = masks.slice(lo, hi + 1).map((m) => m.slice().buffer as ArrayBuffer);
      const msg: ReconTask = { kind: "reconstruct", w: region.w, h: region.h, frames: fr, masks: mk, range: [cs - lo, ce - lo], opts: { onInsufficient: req.allowSpatialFallback ? "spatial" : "error", spatialOnly } };
      return pool.run<Extract<WorkerReply, { type: "done"; kind: "reconstruct" }>>(msg, [...fr, ...mk]);
    };
    const pending = new Map<number, Promise<Extract<WorkerReply, { type: "done"; kind: "reconstruct" }>>>();
    const chunkFiles: string[] = [];
    let status: "ok" | "degraded" = spatialOnly ? "degraded" : "ok";
    const seen = new Set<string>(warnings.map((w) => w.code + w.message));
    for (let k = 0; k < cp.chunks.length; k++) {
      check();
      for (let j = k; j < Math.min(cp.chunks.length, k + cp.concurrency); j++) if (!pending.has(j)) { fail("clean", j); const p = dispatch(j, cp.context); p.catch(() => undefined); pending.set(j, p); }
      let rec: Extract<WorkerReply, { type: "done"; kind: "reconstruct" }>;
      try { rec = await pending.get(k)!; }
      catch (e) {
        // the area behind the object may only be visible further away than the context: retry this chunk once with a wider window if it fits in memory
        if (e instanceof PoolError && e.code === "insufficient_background" && !signal?.aborted) {
          const wide = Math.min(45, Math.floor((limits.rawBudgetBytes / rp / 4 - (cp.chunks[k][1] - cp.chunks[k][0] + 1)) / 2));
          if (wide > cp.context) { retried++; rec = await dispatch(k, wide); } else throw e;
        } else throw e;
      }
      pending.delete(k); check();
      // a few pixels filled from the surroundings because the context window was short: look further for them once, if memory allows, and keep the better result
      if (rec.status === "degraded" && !signal?.aborted) {
        const share = (r: typeof rec) => r.stats.spatialFilled;
        const wide = Math.min(45, Math.floor((limits.rawBudgetBytes / rp / 4 - (cp.chunks[k][1] - cp.chunks[k][0] + 1)) / 2));
        if (wide > cp.context) {
          try { const r2 = await dispatch(k, wide); retried++; if (share(r2) < share(rec)) rec = r2; }
          catch (e) { if (signal?.aborted) throw e; /* keep the first result */ }
        }
      }
      if (rec.status === "degraded") status = "degraded";
      for (const w of rec.warnings) if (!seen.has(w.code + w.message)) { seen.add(w.code + w.message); warnings.push(w); }
      const [cs, ce] = cp.chunks[k], n = ce - cs + 1, after = rec.frames.map((b) => new Uint8Array(b));
      // independent guarantee, outside the worker: nothing outside the selection changed in the unencoded region frames
      for (let i = 0; i < n; i++) { const a = frames[cs + i], b = after[i], m = masks[cs + i]; for (let p = 0; p < m.length; p++) if (!m[p] && (a[p * 3] !== b[p * 3] || a[p * 3 + 1] !== b[p * 3 + 1] || a[p * 3 + 2] !== b[p * 3 + 2])) throw new VideoCleanupError("failed", `Internal check failed: a pixel outside the selection changed in frame ${cs + i}. Nothing was saved.`);
      }
      dbg?.onChunk?.({ chunk: k, start: cs, end: ce, before: frames.slice(cs, ce + 1), after, masks: masks.slice(cs, ce + 1), w: region.w, h: region.h });
      // patch for ffmpeg: RGB from the result, opaque only on the selection
      fail("encode", k);
      const patch = new Uint8Array(n * patchBytes);
      for (let i = 0; i < n; i++) { const b = after[i], m = masks[cs + i], o = i * patchBytes; for (let p = 0; p < m.length; p++) { patch[o + p * 4] = b[p * 3]; patch[o + p * 4 + 1] = b[p * 3 + 1]; patch[o + p * 4 + 2] = b[p * 3 + 2]; patch[o + p * 4 + 3] = m[p] ? 255 : 0; } }
      await engine.writeBytes(release, "patch.rgba", patch); temp.add("patch.rgba");
      const name = `chunk${k}.mp4`; temp.add(name);
      const e = await engine.exec(release, ["-hide_banner", "-ss", Math.max(0, (startFrame + cs - 0.5) / fps).toFixed(6), "-i", inName,
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${region.w}x${region.h}`, "-framerate", fpsExpr, "-i", "patch.rgba",
        "-filter_complex", `[0:v]setpts=N/(${fps}*TB)[b];[1:v]setpts=N/(${fps}*TB),scale=out_color_matrix=${color.matrix}:out_range=${color.range},format=yuva420p[p];[b][p]overlay=${region.x}:${region.y}:format=yuv420:eof_action=pass[v]`,
        "-map", "[v]", "-frames:v", String(n), "-an", "-vsync", "0", "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf), "-pix_fmt", "yuv420p", "-r", fpsExpr, name]);
      await engine.removeFile(release, "patch.rgba");
      if (e.code !== 0) throw explainFailure(e.log);
      chunkFiles.push(name);
      if (dbg?.delayMsPerChunk) await sleep(dbg.delayMsPerChunk);
      const done = k + 1, elapsed = performance.now() - t3, remaining = (elapsed / done) * (cp.chunks.length - done);
      progress("clean", 0.2 + 0.75 * done / cp.chunks.length, `Removing the object (${done}/${cp.chunks.length})`, remaining / 1000);
      // stop and tell the user when reality is far slower than the projection
      if (elapsed + remaining > 2 * plan.estimateMs && elapsed + remaining > (dbg?.slowFloorMs ?? 60_000)) throw new VideoCleanupError("too_slow", `This is taking much longer than expected (about ${Math.round((elapsed + remaining) / 60_000)} minutes in total). It was stopped. Try a shorter clip or a smaller working area.`, { projectedMs: elapsed + remaining, estimateMs: plan.estimateMs });
    }
    ms.clean = performance.now() - t3;

    // ── join: chunks without re-encoding + the original audio stream, untouched
    check(); fail("join");
    const t4 = performance.now();
    await engine.writeBytes(release, "list.txt", new TextEncoder().encode(chunkFiles.map((c) => `file '${c}'`).join("\n"))); temp.add("list.txt"); temp.add("out.mp4");
    const whole = startFrame === 0 && N >= Math.ceil(info.duration * fps - 0.001);
    const withAudio = info.hasAudio;
    const j = await engine.exec(release, ["-hide_banner", "-f", "concat", "-safe", "0", "-i", "list.txt",
      ...(withAudio ? [...(whole ? [] : ["-ss", (startFrame / fps).toFixed(6)]), "-i", inName] : []),
      "-map", "0:v:0", ...(withAudio ? ["-map", "1:a:0"] : []), "-c", "copy", ...(whole ? [] : ["-t", (N / fps).toFixed(6)]), "-movflags", "+faststart", "out.mp4"]);
    if (j.code !== 0) throw explainFailure(j.log);
    const out = await engine.readBytes(release, "out.mp4");
    if (!out || out.byteLength < 1024) throw new VideoCleanupError("failed", "The result was empty. Nothing was saved.");
    if (out.byteLength > limits.bucketBytes) throw new VideoCleanupError("output_too_large", `The result is ${(out.byteLength / MB).toFixed(1)} MB, over the ${limits.bucketBytes / MB} MB storage limit. Use a shorter clip or a higher compression (a larger CRF).`, { bytes: out.byteLength });
    const blob = new Blob([out.slice().buffer], { type: "video/mp4" });
    ms.join = performance.now() - t4; ms.total = performance.now() - T0;
    progress("join", 1, "Done");

    const camera = tr.cameraMoving ? "moving" : "fixed";
    const editParams = {
      kind: "cleanup",
      cleanup: { media: "video", engine: "patchmatch-inpaint", method: "temporal-median+patchmatch", version: CLEANUP_VIDEO_VERSION, ai: false, status,
        tracking: { method: "template-ncc", keyframes: kfs.map((k) => (k.absent ? -k.frame - 1 : k.frame)), counts: tr.counts, camera }, motion: { ...motionInfo, fallback: spatialOnly },
        range: { startFrame, endFrame: startFrame + N }, fps, frames: N, region, chunkFrames: cp.chunkFrames, contextFrames: cp.context, crf, maskMargin: margin,
        warnings: warnings.map((w) => w.code), ms: Math.round(ms.total) },
    };
    return { blob, mime: "video/mp4", ext: "mp4", frames: N, fps, seconds: N / fps, status, warnings, editParams,
      stats: { estimateMs: plan.estimateMs, ms, chunks: cp.chunks.length, chunkFrames: cp.chunkFrames, contextFrames: cp.context, workers: pool.totalSpawned, bytes: out.byteLength, retriedChunks: retried, peakRegionBytes: peakRegion } };
  } catch (e) {
    throw mapError(e, signal);
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      pool.terminateAll();                       // every worker is gone on success, failure and cancel alike
      if (!signal?.aborted) { for (const t of temp) { try { await engine.removeFile(release, t); } catch { /* the engine was force-disposed (editor closed): nothing left to clean */ } } }
      await engine.terminate(release).catch(() => { /* no longer the owner (the editor was disposed and a newer operation took over): there is nothing of ours to stop, and this must not replace the job's own result or error */ });   // a fresh ffmpeg instance per job: wasm memory only grows, so a long-lived one would eventually fail later jobs
    } finally { release(); }                     // exactly once, whatever happened above
  }
}
