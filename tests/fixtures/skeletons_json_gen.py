"""Generate `skeletons_json.slp`, a tiny SLP file that stores skeletons in the
`/skeletons_json` dataset instead of the legacy `metadata/@json` keys.

Read by the `slp-ql-core` tests (src-tauri/slp-ql-core/src/reader.rs). Regenerate with:

    uv run --with h5py --with numpy python tests/fixtures/skeletons_json_gen.py
"""

import json
from pathlib import Path

import h5py
import numpy as np

OUT = Path(__file__).with_name("skeletons_json.slp")

SKELETONS = [
    {
        "name": "fly",
        "nodes": ["head", "thorax", "wingL", "wingR"],
        "edges": [[1, 0], [1, 2], [1, 3]],
        "symmetries": [[2, 3]],
    },
    # Unnamed (no "name" key), numeric-looking and non-ASCII node names, and a key
    # readers do not know.
    {
        "nodes": ["1e3", "0", "épaule", "頭"],
        "edges": [[0, 1], [1, 2], [2, 3]],
        "symmetries": [[0, 3]],
        "future_key": {"ignored": True},
    },
    # Same name as the first skeleton, and no nodes.
    {"name": "fly", "nodes": [], "edges": [], "symmetries": []},
]

METADATA = {
    "version": "2.0.0",
    "videos": [],
    "tracks": [],
    "suggestions": [],
    "negative_anchors": {},
    "provenance": {},
}


def main() -> None:
    blob = json.dumps(SKELETONS, separators=(",", ":"), ensure_ascii=False)
    meta = json.dumps(METADATA, separators=(",", ":"))
    with h5py.File(OUT, "w") as f:
        md = f.require_group("metadata")
        md.attrs["format_id"] = 3.0
        md.attrs["json"] = np.bytes_(meta)
        md.attrs["required_features"] = np.array([b"skeletons_json"], dtype="S")
        f.create_dataset("skeletons_json", data=np.bytes_(blob.encode("utf-8")))
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
