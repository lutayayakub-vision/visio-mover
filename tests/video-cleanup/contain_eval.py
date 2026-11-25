"""Score a cleaned video from the containment fixtures against exact truth: python3 contain_eval.py <fixtures_dir> <name> <result.mp4>
red_left = strongly red pixels left inside the dilated true object; halo = pixels within 3 px of the true object that still differ from the clean truth by > 45 levels (a visible leftover of the object or its edge)."""
import sys, json, numpy as np
sys.path.insert(0, __file__.rsplit("/", 1)[0])
import metrics as M
d, name, res_path = sys.argv[1], sys.argv[2], sys.argv[3]
truth = np.load(f"{d}/{name}_truth.npy").astype(np.int16); mask = np.load(f"{d}/{name}_mask.npy")
res = M.decode_frames(res_path).astype(np.int16); n = min(len(res), len(truth))
def dil(m, r):
    o = m.copy()
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx * dx + dy * dy <= r * r: o |= np.roll(np.roll(m, dy, 1), dx, 2)
    return o
dm = dil(mask[:n], 3)
red = (res[..., 0] > 150) & (res[..., 1] < 80) & (res[..., 2] < 80)
diff = np.abs(res[:n] - truth[:n]).max(axis=3)
halo = (diff > 45) & dm
print(json.dumps(dict(frames=len(res), red_left_max=int((red[:n] & dm).sum(axis=(1, 2)).max()), halo_max=int(halo.sum(axis=(1, 2)).max()),
                      halo_frames=int((halo.sum(axis=(1, 2)) > 0).sum()), mean_err_in_mask=round(float(np.mean([np.abs(res[t] - truth[t]).mean(axis=2)[mask[t]].mean() for t in range(n)])), 2))))
