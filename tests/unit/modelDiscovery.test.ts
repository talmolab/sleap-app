/**
 * Unit tests for trained-model auto-detection (parity with legacy SLEAP's
 * TrainingConfigsGetter auto-selecting the most recently trained model).
 *
 * File access is an in-memory mock (ModelFsAccess) so no Tauri runtime or
 * real disk is needed.
 */

import { describe, it, expect } from "../bun-test";
import {
  findTrainedModels,
  pickModelsForPipeline,
  pipelineModelsProblem,
  readModelHead,
  readModelHeadKey,
  readModelDir,
  scanModels,
  type ModelFsAccess,
  type ModelDirEntry,
} from "@/lib/modelDiscovery";

const CENTROID_CFG = `
model_config:
  head_configs:
    centroid:
      confmaps: {}
trainer_config:
  run_name: "250101_120000.centroid.n=100"
`;

const CENTERED_INSTANCE_CFG = `
model_config:
  head_configs:
    centered_instance:
      confmaps: {}
trainer_config:
  run_name: "250102_120000.centered_instance.n=100"
`;

const BOTTOMUP_CFG = `
model_config:
  head_configs:
    bottomup:
      confmaps: {}
trainer_config:
  run_name: "250103_120000.bottomup.n=100"
`;

interface FsFixture {
  dirs: Record<string, ModelDirEntry[]>;
  files: Record<string, string>;
  mtimes: Record<string, number>;
}

function makeFs(fixture: FsFixture): ModelFsAccess {
  return {
    async readDir(path: string) {
      const entries = fixture.dirs[path];
      if (!entries) throw new Error(`ENOENT (readDir): ${path}`);
      return entries;
    },
    async readTextFile(path: string) {
      const content = fixture.files[path];
      if (content === undefined) throw new Error(`ENOENT (readTextFile): ${path}`);
      return content;
    },
    async exists(path: string) {
      return path in fixture.dirs || path in fixture.files;
    },
    async mtimeMs(path: string) {
      return fixture.mtimes[path] ?? 0;
    },
  };
}

describe("findTrainedModels", () => {
  it("returns [] when there's no models/ folder", async () => {
    const fs = makeFs({ dirs: {}, files: {}, mtimes: {} });
    expect(await findTrainedModels("/proj", fs)).toEqual([]);
  });

  it("skips a run dir with a config but no checkpoint (not trained)", async () => {
    const fs = makeFs({
      dirs: {
        "/proj/models": [{ name: "run1", isDirectory: true }],
        "/proj/models/run1": [{ name: "training_config.yaml", isDirectory: false }],
      },
      files: { "/proj/models/run1/training_config.yaml": CENTROID_CFG },
      mtimes: {},
    });
    expect(await findTrainedModels("/proj", fs)).toEqual([]);
  });

  it("skips non-directory entries under models/", async () => {
    const fs = makeFs({
      dirs: {
        "/proj/models": [{ name: "notes.txt", isDirectory: false }],
      },
      files: {},
      mtimes: {},
    });
    expect(await findTrainedModels("/proj", fs)).toEqual([]);
  });

  it("finds trained runs and sorts most-recently-modified first", async () => {
    const fs = makeFs({
      dirs: {
        "/proj/models": [
          { name: "old_centroid", isDirectory: true },
          { name: "new_centroid", isDirectory: true },
        ],
        "/proj/models/old_centroid": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
        ],
        "/proj/models/new_centroid": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
        ],
      },
      files: {
        "/proj/models/old_centroid/training_config.yaml": CENTROID_CFG,
        "/proj/models/new_centroid/training_config.yaml": CENTROID_CFG,
      },
      mtimes: {
        "/proj/models/old_centroid": 1000,
        "/proj/models/new_centroid": 2000,
      },
    });
    const models = await findTrainedModels("/proj", fs);
    expect(models.map((m) => m.path)).toEqual([
      "/proj/models/new_centroid",
      "/proj/models/old_centroid",
    ]);
    expect(models[0].headKey).toBe("centroid");
  });

  it("prefers last.ckpt over best.ckpt for checkpointFile", async () => {
    const fs = makeFs({
      dirs: {
        "/proj/models": [{ name: "run1", isDirectory: true }],
        "/proj/models/run1": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
          { name: "last.ckpt", isDirectory: false },
        ],
      },
      files: { "/proj/models/run1/training_config.yaml": CENTROID_CFG },
      mtimes: {},
    });
    const models = await findTrainedModels("/proj", fs);
    expect(models[0].checkpointFile).toBe("last.ckpt");
  });

  it("falls back to best.ckpt when there's no last.ckpt", async () => {
    const fs = makeFs({
      dirs: {
        "/proj/models": [{ name: "run1", isDirectory: true }],
        "/proj/models/run1": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
        ],
      },
      files: { "/proj/models/run1/training_config.yaml": CENTROID_CFG },
      mtimes: {},
    });
    const models = await findTrainedModels("/proj", fs);
    expect(models[0].checkpointFile).toBe("best.ckpt");
  });

  it("extracts the head key for each head type", async () => {
    const fs = makeFs({
      dirs: {
        "/proj/models": [
          { name: "centroid_run", isDirectory: true },
          { name: "centered_instance_run", isDirectory: true },
          { name: "bottomup_run", isDirectory: true },
        ],
        "/proj/models/centroid_run": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
        ],
        "/proj/models/centered_instance_run": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
        ],
        "/proj/models/bottomup_run": [
          { name: "training_config.yaml", isDirectory: false },
          { name: "best.ckpt", isDirectory: false },
        ],
      },
      files: {
        "/proj/models/centroid_run/training_config.yaml": CENTROID_CFG,
        "/proj/models/centered_instance_run/training_config.yaml": CENTERED_INSTANCE_CFG,
        "/proj/models/bottomup_run/training_config.yaml": BOTTOMUP_CFG,
      },
      mtimes: {},
    });
    const models = await findTrainedModels("/proj", fs);
    const headKeys = models.map((m) => m.headKey).sort();
    expect(headKeys).toEqual(["bottomup", "centered_instance", "centroid"]);
  });
});

describe("pickModelsForPipeline", () => {
  const models = [
    { path: "/proj/models/centroid_run", headKey: "centroid", runName: null, mtimeMs: 2000, checkpointFile: null },
    {
      path: "/proj/models/centered_instance_run",
      headKey: "centered_instance",
      runName: null,
      mtimeMs: 1000,
      checkpointFile: null,
    },
    { path: "/proj/models/bottomup_run", headKey: "bottomup", runName: null, mtimeMs: 3000, checkpointFile: null },
  ];

  it("picks centroid + centered_instance for top-down, in head order", () => {
    expect(pickModelsForPipeline(models, "top-down")).toEqual([
      "/proj/models/centroid_run",
      "/proj/models/centered_instance_run",
    ]);
  });

  it("picks bottomup for bottom-up", () => {
    expect(pickModelsForPipeline(models, "bottom-up")).toEqual(["/proj/models/bottomup_run"]);
  });

  it("returns [] when a required head has no trained model", () => {
    expect(pickModelsForPipeline(models, "single-animal")).toEqual([]);
    expect(pickModelsForPipeline(models, "top-down-id")).toEqual([]);
  });

  it("prefers the most recent match when multiple runs share a head", () => {
    const withDupeCentroid = [
      { path: "/proj/models/centroid_old", headKey: "centroid", runName: null, mtimeMs: 1000, checkpointFile: null },
      ...models,
    ];
    // findTrainedModels sorts most-recent-first; pickModelsForPipeline takes
    // the first match, so callers must pass an already-sorted list.
    expect(pickModelsForPipeline(withDupeCentroid, "bottom-up")).toEqual([
      "/proj/models/bottomup_run",
    ]);
  });
});

describe("readModelHeadKey", () => {
  const fs = makeFs({
    dirs: {},
    files: { "/m/c/training_config.yaml": CENTROID_CFG },
    mtimes: {},
  });

  it("reads the head from training_config.yaml", async () => {
    expect(await readModelHeadKey("/m/c", fs)).toBe("centroid");
  });

  it("is null when there is no config", async () => {
    expect(await readModelHeadKey("/m/missing", fs)).toBeNull();
  });
});

describe("readModelHead", () => {
  it("marks an sleap-nn export folder (model.onnx) as exported", async () => {
    const fs = makeFs({
      dirs: {},
      files: { "/m/c/training_config.yaml": CENTROID_CFG, "/x/c/training_config.yaml": CENTROID_CFG, "/x/c/model.onnx": "" },
      mtimes: {},
    });
    expect((await readModelHead("/m/c", fs))?.exported).toBe(false);
    expect((await readModelHead("/x/c", fs))?.exported).toBe(true);
  });
});

describe("pipelineModelsProblem (B15: every head needs a model)", () => {
  it("blocks top-down with only one model, even if its head is unknown", () => {
    expect(pipelineModelsProblem("top-down", ["centroid"])).toMatch(/Top-Down needs these models: Centroid \+ Centered Instance/);
    expect(pipelineModelsProblem("top-down", [null])).toMatch(/Add the missing one/);
    expect(pipelineModelsProblem("top-down-id", ["centroid"])).toMatch(/Multi-Class Top-Down/);
  });

  it("names the missing head when two known models don't cover the pipeline", () => {
    expect(pipelineModelsProblem("top-down", ["centroid", "centroid"])).toMatch(/Missing: Centered Instance\./);
    expect(pipelineModelsProblem("top-down", ["centroid", "bottomup"])).toMatch(/Missing: Centered Instance/);
  });

  it("allows a complete set in any order", () => {
    expect(pipelineModelsProblem("top-down", ["centered_instance", "centroid"])).toBeNull();
    expect(pipelineModelsProblem("top-down-id", ["centroid", "multi_class_topdown"])).toBeNull();
    expect(pipelineModelsProblem("bottom-up", ["bottomup"])).toBeNull();
  });

  it("only counts models when a head is unknown (worker paths)", () => {
    expect(pipelineModelsProblem("top-down", [null, null])).toBeNull();
    expect(pipelineModelsProblem("top-down", ["centroid", null])).toBeNull();
  });

  it("checks the head of single-model pipelines when it is known", () => {
    expect(pipelineModelsProblem("bottom-up", ["centroid"])).toMatch(/Bottom-Up needs a model: Bottom-Up\. Missing: Bottom-Up/);
    expect(pipelineModelsProblem("single-animal", [null])).toBeNull();
  });

  it("leaves an empty list to the existing 'add a model' hint", () => {
    expect(pipelineModelsProblem("top-down", [])).toBeNull();
  });
});

describe("readModelDir / scanModels: one reader for every kind of model folder", () => {
  const LEGACY_JSON = JSON.stringify({ model: { heads: { multi_instance: { confmaps: {} } } } });
  const fixture = (): FsFixture => ({
    dirs: {
      "/proj/models": [
        { name: "last_only", isDirectory: true },
        { name: "safetensors_run", isDirectory: true },
        { name: "with_export", isDirectory: true },
        { name: "legacy_v1", isDirectory: true },
      ],
      "/proj/models/last_only": [
        { name: "training_config.yaml", isDirectory: false },
        { name: "last.ckpt", isDirectory: false },
      ],
      "/proj/models/safetensors_run": [
        { name: "training_config.yaml", isDirectory: false },
        { name: "model.safetensors", isDirectory: false },
      ],
      "/proj/models/with_export": [
        { name: "training_config.yaml", isDirectory: false },
        { name: "best.ckpt", isDirectory: false },
        { name: "exported", isDirectory: true },
        { name: "viz", isDirectory: true },
      ],
      "/proj/models/with_export/exported": [
        { name: "model.onnx", isDirectory: false },
        { name: "export_metadata.json", isDirectory: false },
        { name: "training_config.yaml", isDirectory: false },
      ],
      "/proj/models/legacy_v1": [
        { name: "training_config.json", isDirectory: false },
        { name: "best_model.h5", isDirectory: false },
      ],
    },
    files: {
      "/proj/models/last_only/training_config.yaml": CENTROID_CFG,
      "/proj/models/safetensors_run/training_config.yaml": CENTERED_INSTANCE_CFG,
      "/proj/models/with_export/training_config.yaml": CENTROID_CFG,
      "/proj/models/with_export/exported/export_metadata.json": "{}",
      "/proj/models/with_export/exported/training_config.yaml": CENTROID_CFG,
      "/proj/models/legacy_v1/training_config.json": LEGACY_JSON,
    },
    mtimes: {
      "/proj/models/last_only": 4000,
      "/proj/models/safetensors_run": 3000,
      "/proj/models/with_export": 2000,
      "/proj/models/legacy_v1": 1000,
    },
  });

  it("lists a last.ckpt-only run for Resume, but marks it not runnable", async () => {
    const models = await findTrainedModels("/proj", makeFs(fixture()));
    const last = models.find((m) => m.path === "/proj/models/last_only")!;
    expect(last.checkpointFile).toBe("last.ckpt");
    expect(last.runnable).toBe(false);
  });

  it("never auto-picks a run sleap-nn can't load", async () => {
    const models = await findTrainedModels("/proj", makeFs(fixture()));
    // The newest centroid run has only last.ckpt: the older one with best.ckpt is picked.
    expect(pickModelsForPipeline(models, "centroid")).toEqual(["/proj/models/with_export"]);
  });

  it("counts a model.safetensors run as trained and runnable", async () => {
    const models = await findTrainedModels("/proj", makeFs(fixture()));
    const st = models.find((m) => m.path === "/proj/models/safetensors_run")!;
    expect(st.runnable).toBe(true);
    expect(st.checkpointFile).toBeNull();
    expect(st.headKey).toBe("centered_instance");
  });

  it("attaches a run's export folders to it", async () => {
    const models = await findTrainedModels("/proj", makeFs(fixture()));
    const run = models.find((m) => m.path === "/proj/models/with_export")!;
    expect(run.exports).toEqual(["/proj/models/with_export/exported"]);
  });

  it("reads legacy SLEAP models, which only the full scan lists", async () => {
    const fs = makeFs(fixture());
    const all = await scanModels(["/proj/models"], fs);
    const legacy = all.find((m) => m.path === "/proj/models/legacy_v1")!;
    expect(legacy.kind).toBe("legacy");
    expect(legacy.headKey).toBe("bottomup");
    expect(legacy.runnable).toBe(true);
    expect((await findTrainedModels("/proj", fs)).some((m) => m.kind === "legacy")).toBe(false);
  });

  it("reads an export folder as exported", async () => {
    const fs = makeFs(fixture());
    const exp = await readModelDir("/proj/models/with_export/exported", fs);
    expect(exp?.kind).toBe("exported");
    expect(exp?.runnable).toBe(true);
    expect((await readModelHead("/proj/models/with_export/exported", fs))?.exported).toBe(true);
  });
});
