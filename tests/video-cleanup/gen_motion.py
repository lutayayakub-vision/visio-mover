"""Labelled motion sweep for the motion certificate (Stage 2, M4 fix 2).
Every clip: 640x360, 60 frames, 30 fps, a red disc (R=36) crossing the scene, a background whose camera motion is the thing under test.
Writes <out>/<name>.mp4 (what the app would receive), <name>_truth.mkv (lossless clean frames), <name>_mask.npy (packed true object masks) and <out>/manifest.json."""
import sys, json, subprocess, numpy as np
sys.path.insert(0, __file__.rsplit("/", 1)[0])
import scenarios as S
from PIL import Image, ImageFilter
W, H, N, R = S.W, S.H, 60, 36
u = lambda a: np.clip(np.rint(a), 0, 255).astype(np.uint8)
CW, CH = 1400, 900
CANV = {"bricks": u(S.texture_bricks(41, CW, CH)), "waves": u(S.texture_waves(42, CW, CH))}
def lowtex():
    rng = np.random.default_rng(43); a = rng.normal(128, 40, (CH // 16 + 2, CW // 16 + 2, 3)).astype(np.float32)
    im = Image.fromarray(u(a)).resize((CW, CH), Image.BICUBIC); return np.asarray(im)
CANV["lowtex"] = lowtex()
# a camera image is band-limited; sharp synthetic edges would make fractional shifts (bilinear resampling) change the blur from frame to frame
for k in CANV: CANV[k] = np.asarray(Image.fromarray(CANV[k]).filter(ImageFilter.GaussianBlur(1.0)))
def view(canvas, ox, oy):  # W x H window at a sub-pixel position
    im = Image.fromarray(canvas).transform((W, H), Image.AFFINE, (1, 0, ox, 0, 1, oy), resample=Image.BILINEAR)
    return np.asarray(im)
def disc_centre(t): return 80 + 480 * t / (N - 1), 150 + 60 * np.sin(2 * np.pi * t / N * 0.7)
def translation(speed, deg, tex="bricks", jitter=None):
    vx, vy = speed * np.cos(np.radians(deg)), speed * np.sin(np.radians(deg))
    x0, y0 = 380 - vx * N / 2, 270 - vy * N / 2
    rng = np.random.default_rng(7 if jitter is None else jitter); walk = np.cumsum(rng.normal(0, 0.7, (N, 2)), axis=0) if jitter is not None else np.zeros((N, 2))
    return lambda t: view(CANV[tex], x0 + vx * t + walk[t, 0], y0 + vy * t + walk[t, 1])
def zoom(total, tex="bricks"):
    def f(t):
        s = 1 + total * t / (N - 1); cw, ch = W / s, H / s; x0, y0 = (CW - cw) / 2, (CH - ch) / 2
        return np.asarray(Image.fromarray(CANV[tex]).resize((W, H), Image.BILINEAR, box=(x0, y0, x0 + cw, y0 + ch)))
    return f
def rotation(deg_per_frame, extra_speed=0.0):
    def f(t):
        im = Image.fromarray(CANV["bricks"]).rotate(deg_per_frame * t, resample=Image.BILINEAR, center=(CW / 2, CH / 2))
        return view(np.asarray(im), CW / 2 - W / 2 + extra_speed * (t - N / 2), CH / 2 - H / 2)
    return f
def parallax(far, ratio):
    near = np.asarray(Image.fromarray(u(S.texture_waves(44, CW, CH))).filter(ImageFilter.GaussianBlur(1.0)))
    def f(t):
        a = view(CANV["bricks"], 380 + far * t - far * N / 2, 270).copy(); b = view(near, 380 + far * ratio * t - far * ratio * N / 2, 270)
        for r in range(0, H, 120): a[r + 20:r + 90] = b[r + 20:r + 90]
        return a
    return f
def zoom_pan(total, speed):
    z = zoom(total)
    def f(t): return np.roll(z(t), int(round(speed * (t - N / 2))), axis=1)
    return f
CLIPS = []   # (name, family, param, fn, noise)
for sp in (0, 0.5, 1, 2, 3, 4, 6):
    for deg in (0, 90, 180, 45, 225):
        if sp == 0 and deg: continue
        CLIPS.append((f"tr_s{sp}_d{deg}", "translation", f"{sp}px/f {deg}deg", translation(sp, deg), 0))
for sp, deg, sg in [(0, 0, 6), (0, 0, 9), (2, 0, 6), (2, 0, 9), (2, 45, 6), (2, 45, 9), (4, 0, 6), (4, 0, 9), (4, 45, 9), (3, 180, 9), (1, 90, 6), (1, 90, 9)]:
    CLIPS.append((f"trn_s{sp}_d{deg}_n{sg}", "translation", f"{sp}px/f {deg}deg noise {sg}", translation(sp, deg), sg))
for tex in ("waves", "lowtex"): CLIPS.append((f"tr_tex_{tex}", "translation", f"2px/f 0deg {tex}", translation(2, 0, tex), 0))
for seed in (1, 2, 3): CLIPS.append((f"tr_jitter{seed}", "translation", f"handheld jitter seed {seed} + 1.5px/f", translation(1.5, 20, jitter=seed), 0))
for z in (0.005, 0.01, 0.02, 0.04, 0.08, 0.2, 0.4): CLIPS.append((f"zoom_{int(z*1000)}", "zoom", f"{z*100:g}% total", zoom(z), 0))
for r in (0.01, 0.02, 0.03, 0.05, 0.15): CLIPS.append((f"rot_{int(r*100)}", "rotation", f"{r}deg/frame", rotation(r), 0))
for ratio in (1.5, 2, 3, 4): CLIPS.append((f"par_{int(ratio*10)}", "parallax", f"depth ratio {ratio}", parallax(2.5, ratio), 0))
CLIPS.append(("par_light", "parallax", "depth ratio 1.15 (very mild)", parallax(2.5, 1.15), 0))
for z, sp in ((0.02, 3), (0.08, 3)): CLIPS.append((f"zpan_{int(z*100)}", "zoom", f"{z*100:g}% zoom + pan {sp}px/f", zoom_pan(z, sp), 0))
CLIPS.append(("rotpan_3", "rotation", "0.03deg/f + pan 3px/f", rotation(0.03, 3.0), 0))
def steady_then_zoom(t0, per_frame=0.006, speed=2):
    """integer pan (speed px/f) for t < t0, then a zoom (per_frame relative scale change) about the picture centre reached at t0: continuous at t0"""
    x0, y0 = 380 - speed * N / 2, 270
    def f(t):
        if t <= t0: return view(CANV["bricks"], x0 + speed * t, y0)
        s = 1 + per_frame * (t - t0); cx, cy = x0 + speed * t0 + W / 2, y0 + H / 2; cw, ch = W / s, H / s
        return np.asarray(Image.fromarray(CANV["bricks"]).resize((W, H), Image.BILINEAR, box=(cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2)))
    return f
CLIPS.append(("steady_then_zoom", "mixed", "integer pan 2px/f for 36 frames, then a 0.6%/frame zoom", steady_then_zoom(36), 0))
def build(name, fn, noise, out):
    import zlib; rng = np.random.default_rng(zlib.crc32(name.encode()))
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", "30", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", out + name + ".mp4"], stdin=subprocess.PIPE)
    tru = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", "30", "-i", "-", "-c:v", "ffv1", out + name + "_truth.mkv"], stdin=subprocess.PIPE)
    mask = np.zeros((N, H, W), bool)
    for t in range(N):
        bg = fn(t).astype(np.float32)
        if noise: bg = bg + rng.normal(0, noise, bg.shape)
        fr = bg.copy(); cx, cy = disc_centre(t); a = S.paste(fr, S.sprite_disc(cx, cy, R)); mask[t] = a > 0.5
        tru.stdin.write(u(bg).tobytes()); enc.stdin.write(u(fr).tobytes())
    for p in (enc, tru): p.stdin.close(); p.wait()
    np.save(out + name + "_mask.npy", np.packbits(mask, axis=2))
if __name__ == "__main__":
    out = sys.argv[1]; only = sys.argv[2:] 
    for name, fam, par, fn, nz in CLIPS:
        if only and name not in only: continue
        build(name, fn, nz, out)
    json.dump([dict(name=n, family=f, param=p, noise=z) for n, f, p, _, z in CLIPS], open(out + "manifest.json", "w"), indent=1)
    print(len(CLIPS), "clips")
