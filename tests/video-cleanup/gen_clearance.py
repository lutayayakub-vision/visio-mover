"""Fixtures for the exact-clearance message tests (Test-3A fix 3): an asymmetric L-shaped sprite whose true room to a working-area border is EXACTLY 5 px (the requirement), where tracker sub-pixel noise decides accept/refuse.
Fixed camera, 640x360, 60 frames @30fps. Object: asymmetric magenta/cyan L-shaped sprite 96x86 (pixel-aligned edges, so the true bbox is exact).
Working area used for interior tests: REG = x200 y90 w260 h180 (free columns/rows are measured against it)."""
import sys, json, subprocess, numpy as np
from PIL import Image
W, H, N = 640, 360, 60
rs = np.random.RandomState(7)
low = rs.rand(15, 9, 3).astype(np.float32)
bg = np.asarray(Image.fromarray((low * 255).astype(np.uint8)).resize((W, H), Image.BICUBIC), np.float32)
bg = 70 + 0.38 * bg                                            # muted browns/greys: R,G,B in ~70..167
bg += rs.randn(H, W, 1).astype(np.float32) * 0 + rs.randn(H, W, 3).astype(np.float32) * 5
bg += 14 * np.sin(np.arange(W)[None, :, None] * 2 * np.pi / 23.0)  # vertical stripes
bg += 10 * np.sin(np.arange(H)[:, None, None] * 2 * np.pi / 17.0 + 1)
BG = np.clip(np.rint(bg), 0, 255).astype(np.uint8)
SW, SH = 96, 86
a = np.zeros((SH, SW), np.float32)
a[:, 0:34] = 1; a[56:86, :] = 1; a[0:14, 34:70] = 1                      # L body + flag
cy, cx = 14, 17
yy, xx = np.mgrid[0:SH, 0:SW]; a[((xx - cx) ** 2 + (yy - cy) ** 2) < 14 ** 2] = 1
col = np.zeros((SH, SW, 3), np.float32); col[:] = (255, 0, 255)
col[30:50, 8:24] = (0, 255, 255); col[60:80, 40:90:12] = (0, 255, 255)
col[60:80, 50:56] = (255, 255, 0) if False else col[60:80, 50:56]
MASK_SPR = a > 0.5
def frame(x0, y0):
    f = BG.copy(); m = np.zeros((H, W), bool)
    xs0, ys0 = max(0, -x0), max(0, -y0); xs1, ys1 = min(SW, W - x0), min(SH, H - y0)
    if xs1 > xs0 and ys1 > ys0:
        sm = MASK_SPR[ys0:ys1, xs0:xs1]; sub = f[y0 + ys0:y0 + ys1, x0 + xs0:x0 + xs1]
        sub[sm] = col[ys0:ys1, xs0:xs1][sm]; m[y0 + ys0:y0 + ys1, x0 + xs0:x0 + xs1] = sm
    return f, m
def path(keys):                       # (frame, x0, y0) linear, rounded to whole pixels
    def fn(t):
        for (t0, x0, y0), (t1, x1, y1) in zip(keys, keys[1:]):
            if t <= t1:
                k = (t - t0) / (t1 - t0); return int(round(x0 + (x1 - x0) * k)), int(round(y0 + (y1 - y0) * k))
        return keys[-1][1:]
    return fn
RX, RY, RW, RH = 200, 40, 260, 280                     # working area for all interior tests: x200..459, y40..319 (every side inside the video)
CX, CY = RX + (RW - SW) // 2, RY + (RH - SH) // 2
LEFT = lambda d: RX + d                  # object's left column with d free columns to the region's left border
RIGHT = lambda d: RX + RW - 1 - d - (SW - 1)
TOP = lambda d: RY + d
BOTTOM = lambda d: RY + RH - 1 - d - (SH - 1)
F = {}
def trip(a, b, c=None): return path([(0, a[0], a[1]), (30, b[0], b[1]), (N - 1, (c or a)[0], (c or a)[1])])
FAR = 30                                 # room kept on the opposite side, so the object travels more than its own width and uncovers the background
for d in (2, 3, 4, 5, 6):
    F[f"edge_left_{d}"] = trip((RIGHT(FAR), CY + 6), (LEFT(d), CY + 12))
    F[f"edge_right_{d}"] = trip((LEFT(FAR), CY - 6), (RIGHT(d), CY - 12))
    F[f"edge_top_{d}"] = trip((CX + 6, BOTTOM(FAR)), (CX + 14, TOP(d)))
    F[f"edge_bottom_{d}"] = trip((CX - 6, TOP(FAR)), (CX - 14, BOTTOM(d)))
for (nm, fx, fy, ox, oy) in (("tl", LEFT, TOP, RIGHT, BOTTOM), ("tr", RIGHT, TOP, LEFT, BOTTOM), ("bl", LEFT, BOTTOM, RIGHT, TOP), ("br", RIGHT, BOTTOM, LEFT, TOP)):
    for dx, dy in ((5, 5), (4, 4), (4, 6), (6, 4), (6, 6)):
        F[f"corner_{nm}_{dx}_{dy}"] = trip((ox(FAR), oy(FAR)), (fx(dx), fy(dy)))
for nm, st, mdp in (("left", (RIGHT(FAR), CY), (LEFT(-20), CY)), ("right", (LEFT(FAR), CY), (RIGHT(-20), CY)), ("top", (CX, BOTTOM(FAR)), (CX, TOP(-20))), ("bottom", (CX, TOP(FAR)), (CX, BOTTOM(-20))),
                    ("tl", (RIGHT(FAR), BOTTOM(FAR)), (LEFT(-15), TOP(-15))), ("br", (LEFT(FAR), TOP(FAR)), (RIGHT(-15), BOTTOM(-15)))):
    F[f"cross_{nm}"] = trip(st, mdp)
F["leave_left"] = path([(0, RIGHT(FAR), CY), (18, CX, CY), (24, 100, CY), (36, 100, CY), (42, CX, CY), (N - 1, RIGHT(FAR), CY)])
F["leave_bottom"] = path([(0, CX, TOP(FAR)), (18, CX, CY), (24, CX, 335), (36, CX, 335), (42, CX, CY), (N - 1, CX, TOP(FAR))])
F["ctrl"] = path([(0, LEFT(60), CY), (N - 1, RIGHT(60), CY + 20)])     # far from every border
F["ctrl2"] = path([(0, LEFT(15), CY), (N - 1, RIGHT(15), CY + 20)])     # travels 154 px, >= 15 free px from every side
# video-border exemptions (regions flush with the video edges are chosen in the driver)
F["vb_tl_0"] = path([(0, 150, 120), (30, 0, 0), (N - 1, 150, 120)])          # touches the video's top-left corner
F["vb_tl_out"] = path([(0, 150, 120), (30, -30, -20), (N - 1, 150, 120)])    # partly leaves the video at the top-left
F["vb_br_0"] = path([(0, 400, 150), (30, 640 - SW, 360 - SH), (N - 1, 400, 150)])
F["vb_br_out"] = path([(0, 400, 150), (30, 640 - SW + 30, 360 - SH + 20), (N - 1, 400, 150)])
F["vb_left_top4"] = path([(0, 150, 200), (30, 0, 40 + 4), (N - 1, 150, 200)])   # left side flush with the video, top interior at 4 free rows (region y=40)
F["vb_left_top5"] = path([(0, 150, 200), (30, 0, 40 + 5), (N - 1, 150, 200)])
def build(name, fn, out):
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", "30", "-i", "-", "-t", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", out + name + ".mp4"], stdin=subprocess.PIPE)
    mask = np.zeros((N, H, W), np.uint8); pos = []
    for t in range(N):
        x0, y0 = fn(t); f, m = frame(x0, y0); mask[t] = m; pos.append((x0, y0)); p.stdin.write(f.tobytes())
    p.stdin.close(); p.wait()
    np.save(out + name + "_mask.npy", mask)
    for k in (0, 30, 59): mask[k].tofile(f"{out}{name}_k{k}.u8")
    boxes = []
    for t in range(N):
        ys, xs = np.nonzero(mask[t]); boxes.append([int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())] if len(xs) else None)
    json.dump(dict(pos=pos, boxes=boxes), open(out + name + "_meta.json", "w"))
DEFAULT = [f"edge_{s}_5" for s in ("left", "right", "top", "bottom")] + [f"corner_{c}_5_5" for c in ("tl", "tr", "bl", "br")]   # the cases the tests use (the full set is 112 clips)
if __name__ == "__main__":
    out = sys.argv[1]; only = sys.argv[2:] or DEFAULT
    Image.fromarray(BG).save(out + "bg.png")
    np.save(out + "bg.npy", BG)
    for n, f in F.items():
        if not only or n in only: build(n, f, out)
    print(len(F), "fixtures")
