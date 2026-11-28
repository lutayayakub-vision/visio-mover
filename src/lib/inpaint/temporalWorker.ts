/// <reference lib="webworker" />
// Runs tracking and temporal reconstruction off the main thread. Cancelling = terminating this worker (see pool.ts).
import { reconstructVideo, dilateMask, TemporalError, type TemporalOptions } from "./temporal";
import { certifyMotion, type Certificate } from "./motionCert";
import { trackObject, resolveMasks, checkContainment, masksTouchInteriorEdge, interiorSidesTouched, TrackError, type RegionEdges } from "../track/tracker";

export type TrackTask = { kind: "track"; w: number; h: number; frames: ArrayBuffer[]; keyframes: Array<{ frame: number; mask: ArrayBuffer | null; absent?: boolean }>; margin: number; edges?: RegionEdges; clearance?: number };
export type ReconTask = { kind: "reconstruct"; w: number; h: number; frames: ArrayBuffer[]; masks: ArrayBuffer[]; range: [number, number]; opts: Pick<TemporalOptions, "onInsufficient" | "seed" | "spatialOnly"> };
export type CertTask = { kind: "certify"; w: number; h: number; scale: number; fps: number; frames: ArrayBuffer[]; masks: ArrayBuffer[] };
export type WorkerTask = TrackTask | ReconTask | CertTask;
export type WarnOut = { code: string; message: string };
export type WorkerReply =
  | { type: "progress"; fraction: number; label: string }
  | { type: "done"; kind: "track"; masks: ArrayBuffer[]; warnings: WarnOut[]; counts: Record<string, number>; cameraMoving: boolean; ms: number }
  | { type: "done"; kind: "reconstruct"; frames: ArrayBuffer[]; status: "ok" | "degraded"; warnings: WarnOut[]; coverageMin: number; stats: { maskedPixels: number; plateFilled: number; spatialFilled: number; ms: Record<string, number> } }
  | { type: "done"; kind: "certify"; cert: Omit<Certificate, "path">; ms: number }
  | { type: "error"; code: string; message: string; details?: unknown };

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const reply = (m: WorkerReply, transfer: Transferable[] = []) => ctx.postMessage(m, transfer);
let last = 0;
const progress = (fraction: number, label: string) => { const t = Date.now(); if (t - last > 100 || fraction >= 1) { last = t; reply({ type: "progress", fraction, label }); } };

ctx.onmessage = (e: MessageEvent<WorkerTask>) => {
  const m = e.data;
  try {
    if (m.kind === "track") {
      const frames = m.frames.map((b) => new Uint8Array(b));
      const kfs = m.keyframes.map((k) => (k.absent ? { frame: k.frame, absent: true } : { frame: k.frame, mask: new Uint8Array(k.mask!) }));
      const r = trackObject(frames, m.w, m.h, kfs, { onProgress: progress });
      // the WHOLE object (plus the mask margin and a safety pixel) must lie inside the working area on every frame, or the cleanup would leave part of it
      const edges = m.edges ?? { left: false, top: false, right: false, bottom: false };
      const cont = checkContainment(r, edges, m.clearance ?? 0);
      if (!cont.ok) throw new TrackError("region_clipped", `The object does not fit inside the working area on ${cont.violations.length} frame${cont.violations.length > 1 ? "s" : ""}.`, { frames: cont.violations.map((v) => v.frame), worst: cont.worst, needs: cont.needs, exact: cont.exact, marginal: cont.marginal, perFrame: cont.violations.slice(0, 200) });
      const masks = resolveMasks(r).map((x) => dilateMask(x ?? new Uint8Array(m.w * m.h), m.w, m.h, m.margin));
      const touching = masksTouchInteriorEdge(masks, m.w, m.h, edges);
      if (touching.length) throw new TrackError("region_clipped", `The cleaned area reaches the border of the working area on ${touching.length} frames.`, { frames: touching, safetyNet: true, sides: interiorSidesTouched(masks, m.w, m.h, edges, touching) });   // measured facts only: no shortfall, no suggested area
      const bufs = masks.map((x) => x.buffer as ArrayBuffer);
      reply({ type: "done", kind: "track", masks: bufs, warnings: r.warnings.map((w) => ({ code: w.code, message: w.message })), counts: r.counts, cameraMoving: r.camera.moving, ms: r.stats.ms.total }, bufs);
    } else if (m.kind === "certify") {
      const frames = m.frames.map((b) => new Uint8Array(b)), masks = m.masks.map((b) => new Uint8Array(b));
      const { path: _path, ...cert } = certifyMotion(frames, m.w, m.h, masks, { scale: m.scale, fps: m.fps, onProgress: (f) => progress(f, "Checking the camera motion") });
      reply({ type: "done", kind: "certify", cert, ms: cert.ms });
    } else {
      const frames = m.frames.map((b) => new Uint8Array(b)), masks = m.masks.map((b) => new Uint8Array(b));
      const r = reconstructVideo(frames, masks, m.w, m.h, { ...m.opts, range: m.range, onProgress: progress });
      const out = r.frames.slice(m.range[0], m.range[1] + 1).map((f) => f.slice().buffer as ArrayBuffer);
      reply({ type: "done", kind: "reconstruct", frames: out, status: r.status, warnings: r.warnings.map((w) => ({ code: w.code, message: w.message })), coverageMin: Math.min(...r.coverage.slice(m.range[0], m.range[1] + 1)), stats: { maskedPixels: r.stats.maskedPixels, plateFilled: r.stats.plateFilled, spatialFilled: r.stats.spatialFilled, ms: r.stats.ms } }, out);
    }
  } catch (err) {
    if (err instanceof TrackError || err instanceof TemporalError) reply({ type: "error", code: err.code, message: err.message, details: err.details });
    else if (err instanceof RangeError) reply({ type: "error", code: "memory", message: "The device ran out of memory while reconstructing. Try a smaller working region or a shorter range." });
    else reply({ type: "error", code: "failed", message: "Reconstruction failed unexpectedly. Nothing was changed." });
  }
};
