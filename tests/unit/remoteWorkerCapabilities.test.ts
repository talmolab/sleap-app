/**
 * What a Connect worker can run, from `worker.info` (sleap-connect
 * feat/connect-nn04-g): runtime / precision choices, bf16 on old GPUs, gated
 * Hugging Face models, and the box inference options it applies.
 */
import { describe, it, expect } from "../bun-test";
import type { WorkerInfo } from "@/lib/protocolV1/client";
import {
  remoteGatedModelProblem,
  remoteInferenceVersionWarning,
  remotePrecisionNote,
  remotePrecisionOptionBlock,
  remoteRuntimeOptionBlock,
} from "@/lib/remoteVersionGuard";
import {
  remoteIgnoredSettings,
  WORKER_ALL_TRACK_OPTIONS_FEATURE,
  WORKER_PREDICT_OPTIONS_V3_FEATURE,
  WORKER_PREDICT_OPTIONS_V4_FEATURE,
} from "@/lib/remoteInferenceSupport";
import { buildPostTrainingInferenceConfig } from "@/stores/trainingStore";

const GPU: WorkerInfo = {
  gpuModel: "NVIDIA RTX PRO 6000",
  gpuMemoryMb: 97887,
  gpuCount: 1,
  cudaVersion: "13.0",
  gpuComputeCapability: "12.0",
  hfLoggedIn: true,
  sleapNnVersion: "0.4.0a5",
  sleapNnExtras: { backbones: true, export: true, tensorrt: true },
  busy: false,
  features: [WORKER_ALL_TRACK_OPTIONS_FEATURE, WORKER_PREDICT_OPTIONS_V3_FEATURE, WORKER_PREDICT_OPTIONS_V4_FEATURE],
};

/** A Mac / CPU worker: no NVIDIA GPU, no export extras. */
const MAC: WorkerInfo = {
  ...GPU,
  gpuModel: "CPU",
  gpuMemoryMb: 0,
  gpuCount: 0,
  cudaVersion: "N/A",
  gpuComputeCapability: undefined,
  sleapNnExtras: { backbones: true, export: false, tensorrt: false },
};

/** An older worker: none of the new keys. */
const OLD: WorkerInfo = {
  gpuModel: "NVIDIA A40",
  gpuMemoryMb: 46068,
  gpuCount: 2,
  cudaVersion: "12.4",
  sleapNnVersion: "0.4.0a5",
  busy: false,
  features: [WORKER_ALL_TRACK_OPTIONS_FEATURE, WORKER_PREDICT_OPTIONS_V3_FEATURE],
};

describe("remoteRuntimeOptionBlock", () => {
  it("allows every runtime on a GPU worker with the extras", () => {
    for (const r of ["auto", "onnx", "tensorrt"] as const) expect(remoteRuntimeOptionBlock(r, GPU)).toBeNull();
  });

  it("greys out TensorRT on a worker without an NVIDIA GPU", () => {
    const block = remoteRuntimeOptionBlock("tensorrt", MAC);
    expect(block?.short).toBe("no NVIDIA GPU on worker");
    expect(block?.reason).toContain("NVIDIA GPU");
  });

  it("greys out ONNX when the export extra is missing", () => {
    expect(remoteRuntimeOptionBlock("onnx", MAC)?.reason).toContain("export extra");
  });

  it("greys out TensorRT on a GPU worker without the tensorrt package", () => {
    const info = { ...GPU, sleapNnExtras: { ...GPU.sleapNnExtras, tensorrt: false } };
    expect(remoteRuntimeOptionBlock("tensorrt", info)?.reason).toContain("tensorrt package");
    expect(remoteRuntimeOptionBlock("onnx", info)).toBeNull();
  });

  it("never blocks Auto, an unknown worker, or a worker that didn't report extras", () => {
    expect(remoteRuntimeOptionBlock("auto", MAC)).toBeNull();
    expect(remoteRuntimeOptionBlock("tensorrt", undefined)).toBeNull();
    expect(remoteRuntimeOptionBlock("tensorrt", OLD)).toBeNull();
  });
});

describe("remotePrecisionOptionBlock / remotePrecisionNote", () => {
  it("greys out every autocast precision on a worker without an NVIDIA GPU", () => {
    for (const p of ["bf16", "fp16", "bf16-encoder", "fp16-encoder"]) {
      expect(remotePrecisionOptionBlock(p, MAC)?.reason).toContain("no effect");
    }
    expect(remotePrecisionOptionBlock("32", MAC)).toBeNull();
  });

  it("allows them on a GPU worker and when the worker is unknown", () => {
    expect(remotePrecisionOptionBlock("bf16", GPU)).toBeNull();
    expect(remotePrecisionOptionBlock("bf16", undefined)).toBeNull();
  });

  it("notes that bf16 is emulated below compute capability 8.0", () => {
    const turing = { ...GPU, gpuComputeCapability: "7.5" };
    expect(remotePrecisionNote("bf16", turing)).toContain("7.5");
    expect(remotePrecisionNote("bf16-encoder", turing)).toContain("emulates bf16");
    expect(remotePrecisionNote("fp16", turing)).toBeNull();
    expect(remotePrecisionNote("bf16", { ...GPU, gpuComputeCapability: "8.0" })).toBeNull();
    expect(remotePrecisionNote("bf16", OLD)).toBeNull();
  });
});

describe("remoteGatedModelProblem", () => {
  it("says so when the worker reports no Hugging Face login", () => {
    const msg = remoteGatedModelProblem({ ...GPU, hfLoggedIn: false, workerName: "lab-gpu" });
    expect(msg).toContain("lab-gpu");
    expect(msg).toContain("hf auth login");
  });

  it("is quiet when logged in or unknown", () => {
    expect(remoteGatedModelProblem(GPU)).toBeNull();
    expect(remoteGatedModelProblem(OLD)).toBeNull();
    expect(remoteGatedModelProblem(undefined)).toBeNull();
  });
});

const boxCfg = {
  ...buildPostTrainingInferenceConfig({ modelType: "top_down_bbox", modelPaths: ["/m/ci"], inferenceTarget: "user_labeled", videoIndex: 0 }),
  pipeline: "top-down-bbox" as const,
  modelPaths: ["/d", "/c"],
  rescore: true,
  rescoreThreshold: 0.3,
  inferMaxHeight: 640,
  trimInstances: false,
};
const BOX_OPTIONS = ["Rescore keypoint threshold", "Detector input size", "Trim unused instance slots: off"];

describe("box inference options on a worker (predict_options_v4)", () => {
  it("lists them as unapplied on a track_options_v2 worker without predict_options_v4", () => {
    expect(remoteIgnoredSettings(boxCfg, OLD.features)).toEqual(expect.arrayContaining(BOX_OPTIONS));
  });

  it("lists none of them on a worker that applies them", () => {
    const ignored = remoteIgnoredSettings(boxCfg, GPU.features);
    for (const name of BOX_OPTIONS) expect(ignored).not.toContain(name);
  });

  it("still lists them on a worker with neither feature", () => {
    expect(remoteIgnoredSettings(boxCfg, [])).toEqual(expect.arrayContaining(BOX_OPTIONS));
  });
});

describe("remoteInferenceVersionWarning (runtime / precision)", () => {
  const cfg = buildPostTrainingInferenceConfig({ modelType: "single_animal", modelPaths: ["/m"], inferenceTarget: "user_labeled", videoIndex: 0 });

  it("warns about a TensorRT runtime and bf16 on a Mac worker", () => {
    const warn = remoteInferenceVersionWarning({ ...cfg, runtime: "tensorrt", precision: "bf16" }, MAC);
    expect(warn).toContain("TensorRT needs an NVIDIA GPU");
    expect(warn).toContain("Precision bf16 has no effect");
  });

  it("adds the bf16 note on a pre-Ampere GPU", () => {
    expect(remoteInferenceVersionWarning({ ...cfg, precision: "bf16" }, { ...GPU, gpuComputeCapability: "7.0" })).toContain("emulates bf16");
  });

  it("is quiet for defaults and on an older worker that reports none of it", () => {
    expect(remoteInferenceVersionWarning(cfg, MAC)).toBeNull();
    expect(remoteInferenceVersionWarning({ ...cfg, runtime: "tensorrt", precision: "bf16" }, OLD)).toBeNull();
  });
});
