// Generate `skeletons_json_h5wasm.slp`: the same skeletons as `skeletons_json.slp`
// (see skeletons_json_gen.py), written with h5wasm the way sleap-io.js writes a
// scalar JSON dataset (`shape: [], dtype: "S<byteLength>"`). h5wasm marks the string
// UTF-8 and space-padded, where h5py marks it ASCII and null-padded; the
// `slp-ql-core` tests read both.
//
// Also writes `skeletons_json_h5wasm_nulpad.slp`, whose dataset is 32 bytes longer
// than the JSON and ends in NUL bytes: what sleap-io.js leaves after an in-place save
// overwrites the value with shorter JSON (h5wasm cannot delete the dataset). Readers
// strip trailing NULs; space-padding removal alone would leave them.
//
// Regenerate from the repo root with:  bun tests/fixtures/skeletons_json_h5wasm_gen.mjs
import { fileURLToPath } from "node:url";
import h5wasm from "h5wasm/node";

await h5wasm.ready;

const skeletons = [
  { name: "fly", nodes: ["head", "thorax", "wingL", "wingR"], edges: [[1, 0], [1, 2], [1, 3]], symmetries: [[2, 3]] },
  { nodes: ["1e3", "0", "épaule", "頭"], edges: [[0, 1], [1, 2], [2, 3]], symmetries: [[0, 3]], future_key: { ignored: true } },
  { name: "fly", nodes: [], edges: [], symmetries: [] },
];
const metadata = { version: "2.0.0", videos: [], tracks: [], suggestions: [], negative_anchors: {}, provenance: {} };

function write(name, nulPadding) {
  const out = fileURLToPath(new URL(`./${name}`, import.meta.url));
  const f = new h5wasm.File(out, "w");
  f.create_group("metadata");
  const md = f.get("metadata");
  md.create_attribute("format_id", 3.0, null, "<d");
  md.create_attribute("json", JSON.stringify(metadata));
  md.create_attribute("required_features", ["skeletons_json"], [1], "S14");
  const blob = JSON.stringify(skeletons) + "\0".repeat(nulPadding);
  const byteLength = new TextEncoder().encode(blob).length;
  f.create_dataset({ name: "skeletons_json", data: blob, shape: [], dtype: `S${byteLength}` });
  f.close();
  console.log(`wrote ${out} (S${byteLength})`);
}

write("skeletons_json_h5wasm.slp", 0);
write("skeletons_json_h5wasm_nulpad.slp", 32);
