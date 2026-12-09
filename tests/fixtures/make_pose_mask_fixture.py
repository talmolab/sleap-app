"""Write masks Python sleap-io makes from poses, for sleap-app's unit tests.

Usage: python -I make_pose_mask_fixture.py OUT.json
"""

import json
import sys

import numpy as np
import sleap_io as sio

H, W = 90, 120
rng = np.random.default_rng(7)

chain = sio.Skeleton(["a", "b", "c", "d", "e"], edges=[("a", "b"), ("b", "c"), ("c", "d"), ("d", "e")])
loop = sio.Skeleton(["a", "b", "c", "d"], edges=[("a", "b"), ("b", "c"), ("c", "d"), ("d", "a")])

POSES = []
# Random chains, some nodes off-frame, one node missing.
for _ in range(4):
    pts = rng.uniform([-10, -10], [W + 10, H + 10], size=(5, 2))
    POSES.append(("chain", pts))
pts = rng.uniform([10, 10], [W - 10, H - 10], size=(5, 2))
pts[2] = np.nan
POSES.append(("chain", pts))
# Fractional coordinates near pixel boundaries.
POSES.append(("chain", np.array([[20.5, 30.5], [40.0, 30.0], [60.25, 45.75], [80.5, 60.0], [100.0, 70.5]])))
# Collinear and single-point cases (hull degenerates).
POSES.append(("chain", np.array([[10, 10], [30, 30], [50, 50], [np.nan, np.nan], [np.nan, np.nan]])))
POSES.append(("chain", np.array([[60, 40], [np.nan, np.nan], [np.nan, np.nan], [np.nan, np.nan], [np.nan, np.nan]])))
# A loop skeleton (radius big enough to close the hole, and one that isn't).
POSES.append(("loop", np.array([[30, 20], [90, 20], [90, 70], [30, 70]], dtype=float)))

SETTINGS = [
    dict(method="shapes", node_radius=4, edge_radius=2),
    dict(method="shapes", node_radius=10, edge_radius=6),
    dict(method="shapes", node_radius=0, edge_radius=7.5),
    dict(method="shapes", node_radius=9, edge_radius=0),
    dict(method="shapes", node_radius=6, edge_radius=3, quad_segs=2),
    dict(method="convex_hull", radius=0),
    dict(method="convex_hull", radius=8),
    dict(method="convex_hull", radius=5, quad_segs=3),
]


def runs(mask):
    """Run lengths of the row-major mask, starting with a background run."""
    flat = mask.ravel().astype(np.uint8)
    out, cur, n = [], 0, 0
    for v in flat:
        if v == cur:
            n += 1
        else:
            out.append(n)
            cur, n = v, 1
    out.append(n)
    return out


import sleap_io.model.roi as _roi

_orig_fill = _roi._scanline_fill


def _fixed_fill(coords, mask, height, width, fill=True):
    """sleap-io's _scanline_fill, with spans clamped to the frame (no negative slice ends)."""
    min_y = max(0, int(np.floor(coords[:, 1].min())))
    max_y = min(height - 1, int(np.floor(coords[:, 1].max())))
    for y in range(min_y, max_y + 1):
        xs = []
        for i in range(len(coords) - 1):
            y0, y1 = coords[i, 1], coords[i + 1, 1]
            if y0 == y1:
                continue
            if min(y0, y1) <= y + 0.5 < max(y0, y1):
                x0, x1 = coords[i, 0], coords[i + 1, 0]
                xs.append(x0 + (y + 0.5 - y0) / (y1 - y0) * (x1 - x0))
        xs.sort()
        for j in range(0, len(xs) - 1, 2):
            x_start = min(width, max(0, int(np.floor(xs[j]))))
            x_end = min(width, max(0, int(np.ceil(xs[j + 1]))))
            mask[y, x_start:x_end] = fill


def make_mask(inst, kw, fixed):
    _roi._scanline_fill = _fixed_fill if fixed else _orig_fill
    try:
        return np.asarray(inst.to_mask(H, W, **kw).data, dtype=bool)
    finally:
        _roi._scanline_fill = _orig_fill


def holes_in(pts, skel, s):
    g = _roi._pose_to_geometry(
        pts,
        skel.edge_inds,
        method=s["method"],
        node_radius=s.get("node_radius", 0),
        edge_radius=s.get("edge_radius", 0),
        radius=s.get("radius", 0),
        quad_segs=s.get("quad_segs", 8),
    )
    return int(sum(len(p.interiors) for p in getattr(g, "geoms", [g]) if hasattr(p, "interiors")))


cases = []
for kind, pts in POSES:
    skel = chain if kind == "chain" else loop
    inst = sio.Instance.from_numpy(pts, skeleton=skel)
    for s in SETTINGS:
        kw = {k: v for k, v in s.items()}
        try:
            mask = make_mask(inst, kw, fixed=False)
            fixed = make_mask(inst, kw, fixed=True)
        except ValueError:
            continue
        cases.append(
            dict(
                points=[[None if np.isnan(v) else float(v) for v in p] for p in pts],
                edges=[list(e) for e in skel.edge_inds],
                settings=dict(
                    method=s["method"],
                    nodeRadius=s.get("node_radius", 0),
                    edgeRadius=s.get("edge_radius", 0),
                    hullRadius=s.get("radius", 0),
                    quadSegs=s.get("quad_segs", 8),
                ),
                area=int(mask.sum()),
                runs=runs(mask),
                # Same, with sleap-io's off-frame scanline bug fixed (spans left of
                # the frame give a negative slice end, which numpy reads from the
                # row's end and fills most of the row).
                areaFixed=int(fixed.sum()),
                runsFixed=runs(fixed),
                # Holes in the merged shape: sleap-io clears a hole's whole
                # floor..ceil span, border pixels included; sleap-app doesn't.
                holes=holes_in(pts, skel, s),
            )
        )

json.dump(dict(height=H, width=W, sleap_io=sio.__version__, cases=cases), open(sys.argv[1], "w"))
print(len(cases), "cases written to", sys.argv[1])
