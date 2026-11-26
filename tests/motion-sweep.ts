/**
 * Stage 2 / M4 fix 2: labelled motion sweep. For every clip of tests/video-cleanup/gen_motion.py it measures
 *   (a) the TRUE reconstruction error of the temporal reconstruction (against the lossless clean frames, using the exact object masks), and
 *   (b) the motion certificate's verdict (src/lib/inpaint/motionCert.ts) on the low-resolution full-scene copy,
 * and reports false acceptances / false refusals against the quality budget.
 *   npx tsx tests/motion-sweep.ts measure [part/parts]     -> tests/out/vc-motion/results-<part>.json
 *   npx tsx tests/motion-sweep.ts report                    -> table + gates (exit 1 on failure)
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { reconstructVideo, dilateMask, TemporalError } from "../src/lib/inpaint/temporal";
import { certifyMotion, LIMITS } from "../src/lib/inpaint/motionCert";

const DIR = "tests/out/vc-motion/", W = 640, H = 360, N = 60, LW = 320, LH = 180, SCALE = 2;
/** calibrated quality budget: levels above the clip's own codec floor (see docs / motion_calibration.json) */
export const BUDGET = JSON.parse(readFileSync("tests/video-cleanup/motion_calibration.json", "utf8")).budget as { meanExcess: number; maxExcess: number };
const raw = (args: string[], size: number): Uint8Array[] => {
  const r = spawnSync("ffmpeg", ["-v", "error", ...args, "-f", "rawvideo", "-"], { maxBuffer: 1 << 30 }); if (r.status !== 0) throw new Error(String(r.stderr));
  const b = r.stdout, out: Uint8Array[] = []; for (let o = 0; o + size <= b.length; o += size) out.push(new Uint8Array(b.buffer, b.byteOffset + o, size).slice()); return out;
};
function unpackMasks(path: string): Uint8Array[] {
  const b = readFileSync(path), hl = b.readUInt16LE(8), d = b.subarray(10 + hl), rowB = W / 8, out: Uint8Array[] = [];
  for (let t = 0; t < N; t++) { const m = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) m[y * W + x] = (d[(t * H + y) * rowB + (x >> 3)] >> (7 - (x & 7))) & 1; out.push(m); }
  return out;
}
const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);

type Row = { name: string; family: string; param: string; coverage: boolean; excessMean: number | null; excessMax: number | null; floor: number | null; spread: number; drift: number; ok: boolean; cause: string; blocks: number; certMs: number; reconMs: number; cuts: number };
function measure(name: string, family: string, param: string): Row {
  const frames = raw(["-i", `${DIR}${name}.mp4`, "-pix_fmt", "rgb24"], W * H * 3), truth = raw(["-i", `${DIR}${name}_truth.mkv`, "-pix_fmt", "rgb24"], W * H * 3);
  const gray = raw(["-i", `${DIR}${name}.mp4`, "-vf", `scale=${LW}:${LH}:flags=area,format=gray`], LW * LH);
  const masks = unpackMasks(`${DIR}${name}_mask.npy`), dil = masks.map((m) => dilateMask(m, W, H, 4));
  // certificate on the low-resolution scene; the object (dilated) is excluded; focus = the area the object travels through, grown by its own size
  const low = dil.map((m) => { const o = new Uint8Array(LW * LH); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (m[y * W + x]) o[(y >> 1) * LW + (x >> 1)] = 1; return o; });
  const focus = { x0: 20, y0: 20, x1: LW - 20, y1: LH - 20 };
  const c = certifyMotion(gray, LW, LH, low, { scale: SCALE, fps: 30, focus });
  // true error of the temporal reconstruction with the exact masks
  let excessMean: number | null = null, excessMax: number | null = null, floor: number | null = null, coverage = false, reconMs = 0;
  try {
    const t0 = performance.now(); const res = reconstructVideo(frames, dil, W, H, { verify: false }); reconMs = performance.now() - t0;
    const err: number[] = [], fl: number[] = [];
    for (let t = 0; t < N; t++) { let s = 0, n = 0, s2 = 0, n2 = 0; const m = masks[t], f = res.frames[t], tr = truth[t], src = frames[t];
      for (let i = 0; i < W * H; i++) { const a = Math.abs(f[i * 3] - tr[i * 3]) + Math.abs(f[i * 3 + 1] - tr[i * 3 + 1]) + Math.abs(f[i * 3 + 2] - tr[i * 3 + 2]);
        if (m[i]) { s += a / 3; n++; } else if (!dil[t][i]) { s2 += (Math.abs(src[i * 3] - tr[i * 3]) + Math.abs(src[i * 3 + 1] - tr[i * 3 + 1]) + Math.abs(src[i * 3 + 2] - tr[i * 3 + 2])) / 3; n2++; } }
      err.push(n ? s / n : 0); fl.push(n2 ? s2 / n2 : 0); }
    floor = mean(fl); excessMean = mean(err) - floor; excessMax = Math.max(...err.map((e, t) => e - fl[t]));
  } catch (e) { if (e instanceof TemporalError && e.code === "insufficient_background") coverage = true; else throw e; }
  return { name, family, param, coverage, excessMean, excessMax, floor, spread: c.spread, drift: c.drift, ok: c.ok, cause: c.cause, blocks: Math.min(...c.pairs.map((p) => p.blocks), 999), certMs: c.ms, reconMs, cuts: c.cuts.length };
}
const cmd = process.argv[2];
if (cmd === "measure") {
  const man = JSON.parse(readFileSync(DIR + "manifest.json", "utf8")) as Array<{ name: string; family: string; param: string }>;
  const [k, n] = (process.argv[3] ?? "0/1").split("/").map(Number), rows: Row[] = [];
  man.forEach((m, i) => { if (i % n !== k) return; if (!existsSync(`${DIR}${m.name}_mask.npy`)) return; const r = measure(m.name, m.family, m.param); rows.push(r); console.log(JSON.stringify(r)); });
  writeFileSync(`${DIR}results-${k}.json`, JSON.stringify(rows, null, 1));
} else if (cmd === "report") {
  const rows: Row[] = readdirSync(DIR).filter((f) => f.startsWith("results-")).flatMap((f) => JSON.parse(readFileSync(DIR + f, "utf8")));
  const lim = LIMITS, usable = rows.filter((r) => !r.coverage);
  const supported = (r: Row) => r.excessMean! <= BUDGET.meanExcess && r.excessMax! <= BUDGET.maxExcess;
  console.table(rows.sort((a, b) => a.name.localeCompare(b.name)).map((r) => ({ clip: r.name, family: r.family, "excess mean": r.excessMean?.toFixed(2) ?? "coverage", "excess max": r.excessMax?.toFixed(2) ?? "", budget: r.coverage ? "n/a" : supported(r) ? "within" : "OVER", spread: r.spread.toFixed(2), drift: r.drift.toFixed(2), verdict: r.ok ? "accept" : "refuse", cause: r.cause })));
  const falseAccept = usable.filter((r) => r.ok && !supported(r)), tr = usable.filter((r) => r.family === "translation"), falseRefuse = tr.filter((r) => !r.ok && supported(r));
  const unsupported = usable.filter((r) => !supported(r));
  console.log(`limits: spread ≤ ${lim.spreadMaxPx} px, drift ≤ ${lim.driftMaxPx} px; budget: mean excess ≤ ${BUDGET.meanExcess}, worst-frame excess ≤ ${BUDGET.maxExcess} levels`);
  console.log(`clips ${rows.length} (coverage-limited, not judged: ${rows.length - usable.length}); over budget: ${unsupported.length}; translation clips: ${tr.length}`);
  console.log(`FALSE ACCEPTS (accepted but over budget): ${falseAccept.length} ${falseAccept.map((r) => r.name).join(", ")}`);
  console.log(`FALSE REFUSALS (translation within budget but refused): ${falseRefuse.length}/${tr.length} = ${(100 * falseRefuse.length / Math.max(1, tr.length)).toFixed(1)}%  ${falseRefuse.map((r) => r.name).join(", ")}`);
  const ct = rows.map((r) => r.certMs).sort((a, b) => a - b); console.log(`certificate time (60 frames, 320x180): median ${ct[ct.length >> 1].toFixed(0)} ms, max ${ct[ct.length - 1].toFixed(0)} ms`);
  const fail = falseAccept.length > 0 || falseRefuse.length > 0.02 * tr.length;
  console.log(fail ? "SWEEP GATES FAILED" : "SWEEP GATES PASSED"); process.exit(fail ? 1 : 0);
}
