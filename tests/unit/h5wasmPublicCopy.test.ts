/**
 * `public/h5wasm/h5wasm.js` is the h5wasm build the app's workers load (see
 * `H5WASM_URL` in `src/lib/loadProject.ts`). It must be the same h5wasm that
 * sleap-io.js depends on: sleap-io.js's worker code and filter plugins are
 * built against that version, and a stale copy reads some files wrongly. When
 * this fails after a sleap-io.js update, copy the installed file over it.
 */

import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

/** h5wasm's IIFE build, resolved from sleap-io.js's folder as it is installed. */
function installedH5wasmIife(): string {
  const sleapIo = Bun.resolveSync("@talmolab/sleap-io.js", ROOT);
  // h5wasm's ESM entry is <package>/dist/esm/hdf5_hl.js.
  const esm = Bun.resolveSync("h5wasm", dirname(sleapIo));
  return join(dirname(esm), "..", "iife", "h5wasm.js");
}

describe("public/h5wasm/h5wasm.js", () => {
  it("is the h5wasm build sleap-io.js uses", () => {
    const committed = readFileSync(join(ROOT, "public", "h5wasm", "h5wasm.js"));
    const installed = readFileSync(installedH5wasmIife());
    expect(committed.equals(installed)).toBe(true);
  });
});
