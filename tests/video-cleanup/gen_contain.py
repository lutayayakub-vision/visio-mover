"""Synthetic fixtures for the working-area containment tests (Stage 2, M4 fix 1).
Fixed camera, bricks background (640x360), red disc R=36 on a chosen path, 60 frames, no audio.
Writes <out>/<name>.mp4, <name>_truth.npy (clean frames), <name>_mask.npy (true object), <name>_k0.u8 (keyframe-0 mask, full frame).
Working area used by the tests: x=200, y=100, w=240, h=160 (every side inside the video)."""
import sys, subprocess, numpy as np
sys.path.insert(0, __file__.rsplit("/", 1)[0])
import scenarios as S
W, H, N, R = S.W, S.H, 60, 36
u = lambda a: np.clip(np.rint(a), 0, 255).astype(np.uint8)
BG = u(S.texture_bricks(31, W, H))
lerp = lambda a, b, t: a + (b - a) * t
def path(points):  # piecewise-linear through (t_frac, x, y) points
    def f(t):
        q = t / (N - 1)
        for (t0, x0, y0), (t1, x1, y1) in zip(points, points[1:]):
            if q <= t1 + 1e-9:
                k = (q - t0) / (t1 - t0); return lerp(x0, x1, k), lerp(y0, y1, k)
        return points[-1][1:]
    return f
PATHS = {
    "inside": path([(0, 260, 150), (1, 380, 210)]),
    "cross_top": path([(0, 240, 175), (0.5, 320, 118), (1, 400, 175)]),
    "cross_bottom": path([(0, 240, 185), (0.5, 320, 252), (1, 400, 185)]),
    "cross_left": path([(0, 380, 180), (0.5, 222, 180), (1, 380, 180)]),
    "cross_right": path([(0, 260, 180), (0.5, 420, 180), (1, 260, 180)]),
    "cross_corner": path([(0, 380, 200), (0.5, 218, 118), (1, 380, 200)]),
    "leave_reenter": path([(0, 320, 170), (0.3, 320, 170), (0.45, 320, 40), (0.6, 320, 40), (0.75, 320, 170), (1, 320, 170)]),
}
for d in range(0, 9):                 # nearest approach to the top border: d px of room between the object and the border
    PATHS[f"graze_top_{d}"] = path([(0, 250, 136 + d + 14), (0.5, 320, 136 + d), (1, 390, 136 + d + 14)])
def build(name, fn, out):
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", "30", "-i", "-", "-t", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", out + name + ".mp4"], stdin=subprocess.PIPE)
    truth = np.repeat(BG[None], N, 0); mask = np.zeros((N, H, W), bool)
    for t in range(N):
        fr = BG.astype(np.float32).copy(); cx, cy = fn(t); a = S.paste(fr, S.sprite_disc(cx, cy, R)); mask[t] = a > 0.5
        p.stdin.write(u(fr).tobytes())
    p.stdin.close(); p.wait()
    np.save(out + name + "_truth.npy", truth); np.save(out + name + "_mask.npy", mask); mask[0].astype(np.uint8).tofile(out + name + "_k0.u8")
if __name__ == "__main__":
    out = sys.argv[1]
    for n, f in PATHS.items(): build(n, f, out)
    print(len(PATHS), "fixtures")
