/**
 * MXFP8 / NVFP4 export and NVFP4 quantization-aware training (sleap-nn
 * 0.4.0a3). Flags follow sleap_nn/export/cli.py on `release/0.4`, and the QAT
 * keys its QATConfig (sleap_nn/config/trainer_config.py).
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { buildExportArgs, isQuantizedPrecision } from "@/platform/exportArgs";
import { sanitizeModelExportDefaults } from "@/lib/computeDefaults";
import { DEFAULT_QAT_SETTINGS, qatProblems, readQatSettings, writeQatSettings } from "@/lib/qat";
import { applyHyperparamsToYaml, useTrainingStore } from "@/stores/trainingStore";
import { remoteTrainingVersionProblem } from "@/lib/remoteVersionGuard";
import type { WorkerInfo } from "@/lib/protocolV1/client";

/** sleap-nn 0.4 QATConfig fields and allowed values. */
const QAT_KEYS = new Set(["format", "targets", "block_size", "amax_ema_decay"]);

const after = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

describe("quantized export args", () => {
  it("mxfp8: TensorRT on the GPU, no ranges", () => {
    const args = buildExportArgs({
      modelPaths: ["/m"],
      outputDir: "/o",
      format: "tensorrt",
      precision: "mxfp8",
      quant: { calibration: ["/val.slp"], actAmax: "/a.json" },
    });
    expect(after(args, "--precision")).toEqual(["mxfp8"]);
    expect(after(args, "--device")).toEqual(["cuda"]);
    // sleap-nn ignores ranges for mxfp8 (with a note); the app doesn't send them.
    expect(args).not.toContain("--calibration");
    expect(args).not.toContain("--act-amax");
  });

  it("nvfp4: repeatable calibration files, frames, ranges file and layer globs", () => {
    const args = buildExportArgs({
      modelPaths: ["/m"],
      outputDir: "/o",
      format: "both",
      precision: "nvfp4",
      quant: { calibration: ["/a.slp", "/b.slp"], calibrationFrames: 32, actAmax: "/amax.json", quantTargets: ["backbone.enc.*.mlp.fc*", " "] },
    });
    expect(after(args, "--calibration")).toEqual(["/a.slp", "/b.slp"]);
    expect(after(args, "--calibration-frames")).toEqual(["32"]);
    expect(after(args, "--act-amax")).toEqual(["/amax.json"]);
    expect(after(args, "--quant-targets")).toEqual(["backbone.enc.*.mlp.fc*"]);
  });

  it("no calibration files: no --calibration-frames", () => {
    const args = buildExportArgs({ modelPaths: ["/m"], outputDir: "/o", format: "tensorrt", precision: "nvfp4", quant: { calibrationFrames: 8 } });
    expect(args).not.toContain("--calibration-frames");
  });

  it("other precisions and ONNX never get the quantization flags (sleap-nn refuses them)", () => {
    const quant = { calibration: ["/a.slp"], actAmax: "/a.json", quantTargets: ["x"] };
    for (const args of [
      buildExportArgs({ modelPaths: ["/m"], outputDir: "/o", format: "tensorrt", precision: "fp16", quant }),
      buildExportArgs({ modelPaths: ["/m"], outputDir: "/o", format: "onnx", precision: "nvfp4", quant }),
    ]) {
      for (const flag of ["--calibration", "--act-amax", "--quant-targets", "--device"]) expect(args).not.toContain(flag);
    }
  });

  it("isQuantizedPrecision", () => {
    expect(isQuantizedPrecision("mxfp8")).toBe(true);
    expect(isQuantizedPrecision("nvfp4")).toBe(true);
    expect(isQuantizedPrecision("fp16")).toBe(false);
  });

  it("a quantized precision is never a saved default (it needs per-model options)", () => {
    expect(sanitizeModelExportDefaults({ format: "tensorrt", precision: "nvfp4" }).precision).toBe("fp16");
  });
});

describe("QAT config", () => {
  it("off: writes no qat key (0.4.0a2 and older refuse it)", () => {
    const trainer: Record<string, unknown> = {};
    writeQatSettings(trainer, DEFAULT_QAT_SETTINGS);
    expect("qat" in trainer).toBe(false);
  });

  it("on: writes sleap-nn's QATConfig, and reads it back", () => {
    const trainer: Record<string, unknown> = {};
    writeQatSettings(trainer, { enabled: true, targets: ["backbone.enc.*"], amaxEmaDecay: 0.95 });
    const q = trainer.qat as Record<string, unknown>;
    for (const k of Object.keys(q)) expect([k, QAT_KEYS.has(k)]).toEqual([k, true]);
    expect(q).toEqual({ format: "nvfp4", targets: ["backbone.enc.*"], block_size: 16, amax_ema_decay: 0.95 });
    expect(readQatSettings(trainer)).toEqual({ enabled: true, targets: ["backbone.enc.*"], amaxEmaDecay: 0.95 });
  });

  it("goes through applyHyperparamsToYaml on a ViT preset", () => {
    const text = readFileSync(join(import.meta.dir, "../../src/assets/training_profiles/baseline_vit.topdown.yaml"), "utf8");
    const cf = useTrainingStore.getState().parseYamlConfig(text, "v.yaml", "centered_instance")!;
    expect(cf.hyperparams.qat.enabled).toBe(false);
    const doc = yaml.load(
      applyHyperparamsToYaml(text, { ...cf.hyperparams, qat: { ...DEFAULT_QAT_SETTINGS, enabled: true } }),
    ) as { trainer_config: { qat: Record<string, unknown> } };
    expect(doc.trainer_config.qat).toEqual({ format: "nvfp4", targets: null, block_size: 16, amax_ema_decay: 0.98 });
  });

  it("problems: gradient checkpointing, and no default layers without a plain ViT", () => {
    const on = { ...DEFAULT_QAT_SETTINGS, enabled: true };
    expect(qatProblems(on, { plainVit: true, gradientCheckpointing: false })).toEqual([]);
    expect(qatProblems(on, { plainVit: true, gradientCheckpointing: true }).length).toBe(1);
    expect(qatProblems(on, { plainVit: false, gradientCheckpointing: false }).length).toBe(1);
    expect(qatProblems({ ...on, targets: ["x.*"] }, { plainVit: false, gradientCheckpointing: false })).toEqual([]);
  });

  it("remote training needs a 0.4.0a3 worker", () => {
    const worker = (v: string) => ({ sleapNnVersion: v, sleapNnExtras: { backbones: true }, features: [] }) as unknown as WorkerInfo;
    const configs = [{ modelType: "centered_instance", hyperparams: { backbone: "pretrained", qat: { enabled: true } } }];
    expect(remoteTrainingVersionProblem({ modelType: "top_down", configs, workerInfo: worker("0.4.0a2") })).toContain("Quantization-aware");
    expect(remoteTrainingVersionProblem({ modelType: "top_down", configs, workerInfo: worker("0.4.0a3") })).toBeNull();
  });
});
