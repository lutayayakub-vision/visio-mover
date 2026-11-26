"""Evaluate a cleaned clip from the motion sweep fixtures: python3 -I motion_eval.py <dir> <name> <output.mp4> [start] [end]
Reports, over the evaluated frames: mean absolute error inside the (dilated) true object mask against the lossless clean frames, and leftover red pixels."""
import sys, json, subprocess, numpy as np
d, name, out = sys.argv[1], sys.argv[2], sys.argv[3]
start = int(sys.argv[4]) if len(sys.argv) > 4 else 0
W, H = 640, 360
def frames(path):
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], capture_output=True, check=True)
    return np.frombuffer(r.stdout, np.uint8).reshape(-1, H, W, 3)
o, t = frames(out), frames(d + name + "_truth.mkv")
m = np.unpackbits(np.load(d + name + "_mask.npy"), axis=2)[:, :, :W].astype(bool)
n = len(o); t = t[start:start + n]; m = m[start:start + n]
from scipy.ndimage import binary_dilation
errs, red = [], 0
for i in range(n):
    md = binary_dilation(m[i], iterations=4)
    errs.append(float(np.abs(o[i].astype(int) - t[i].astype(int))[md].mean()))
    f = o[i].astype(int); red = max(red, int(((f[..., 0] > 170) & (f[..., 1] < 70) & (f[..., 2] < 70)).sum()))
print(json.dumps(dict(frames=n, mean_err=float(np.mean(errs)), max_err=float(np.max(errs)), red_left_max=red)))
