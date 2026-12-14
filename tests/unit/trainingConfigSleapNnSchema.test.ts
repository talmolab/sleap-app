/**
 * Opt-in: the training configs the app writes for newer sleap-nn options,
 * loaded by a real sleap-nn's own config check (`verify_training_cfg`: the
 * structured-schema merge every `sleap-nn train` runs first). Unknown keys,
 * bad types and refused values fail here.
 *
 * Runs only when SLEAP_NN_PYTHON names a Python with sleap-nn installed, e.g.
 *   SLEAP_NN_PYTHON=~/.local/share/uv/tools/sleap-nn/bin/python bun run test tests/unit/trainingConfigSleapNnSchema.test.ts
 * CI has no sleap-nn, so it skips there; the key-set tests in
 * embeddingModel.test.ts cover the same writes without one.
 */
import { describe, it, expect } from "../bun-test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { applyHyperparamsToYaml, useTrainingStore, type ConfigHyperparams } from "@/stores/trainingStore";
import { DEFAULT_EMBEDDING_SETTINGS } from "@/lib/embeddingModel";

const PYTHON = process.env.SLEAP_NN_PYTHON?.replace(/^~/, process.env.HOME ?? "~");
const profilesDir = join(import.meta.dir, "../../src/assets/training_profiles");
const profile = (name: string) => readFileSync(join(profilesDir, name), "utf8");

function written(name: string, hp: Partial<ConfigHyperparams>): string {
  const text = profile(name);
  const cf = useTrainingStore.getState().parseYamlConfig(text, name, "config");
  if (!cf) throw new Error(`parse failed: ${name}`);
  return applyHyperparamsToYaml(text, { ...cf.hyperparams, ...hp });
}

/** Each config's file name → sleap-nn's verdict ("ok" or the error). */
function verify(configs: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "sleapnn-schema-"));
  for (const [name, text] of Object.entries(configs)) writeFileSync(join(dir, `${name}.yaml`), text);
  const script = `
import json, sys, pathlib
from omegaconf import OmegaConf
from sleap_nn.config.training_job_config import verify_training_cfg
out = {}
for p in sorted(pathlib.Path(sys.argv[1]).glob("*.yaml")):
    try:
        verify_training_cfg(OmegaConf.load(p))
        out[p.stem] = "ok"
    except Exception as e:
        out[p.stem] = f"{type(e).__name__}: {e}"
print(json.dumps(out))
`;
  const r = spawnSync(PYTHON!, ["-I", "-c", script, dir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
}

describe.skipIf(!PYTHON)("app-written configs load in sleap-nn (SLEAP_NN_PYTHON)", () => {
  it("re-ID embedding model", () => {
    const result = verify({
      embedding_preset: written("baseline.embedding.yaml", {}),
      embedding_unet: written("baseline.embedding.yaml", { backbone: "unet", maxStride: 16 }),
      embedding_custom: written("baseline.embedding.yaml", {
        embedding: {
          ...DEFAULT_EMBEDDING_SETTINGS,
          pool: "gem",
          freezeBackbone: true,
          anchorPart: "head",
          centroidFallback: "bbox_center",
          detectionMode: "mask",
          positivesScope: "tracklet",
          negativeSources: ["same_frame"],
          restrictSameVideo: true,
          loss: "infonce",
          sampler: "within_video",
          burnIn: true,
          backgroundFill: "grey",
          cropCentering: "mask_com",
          selectMetric: "eer",
        },
      }),
    });
    expect(result).toEqual({ embedding_custom: "ok", embedding_preset: "ok", embedding_unet: "ok" });
  }, 120_000);
});
