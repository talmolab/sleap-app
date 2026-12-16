/**
 * sleap-nn version gates for training options newer than the oldest sleap-nn
 * the app may meet (a 0.3.x install on the stable channel, or an older
 * Connect worker). One check for both places that start training: the
 * Training panel (local sleap-nn) and the remote guard (the worker's
 * sleap-nn), so a too-old sleap-nn never gets a config it can't parse.
 */

import { embeddingVersionProblem, embeddingProblems, type EmbeddingSettings } from "@/lib/embeddingModel";
import {
  cropHeadExtrasProblems,
  cropHeadExtrasVersionProblem,
  simccVariant,
  type CropHeadExtras,
} from "@/lib/cropHeadExtras";

interface GateConfig {
  /** A reused (already trained) model: nothing is trained, so nothing to check. */
  reuse?: unknown;
  /** The config's ConfigHyperparams (loosely typed: callers pass narrower shapes). */
  hyperparams?: unknown;
}

type GateHyperparams = {
  embedding?: EmbeddingSettings;
  dataPipeline?: string;
  cropExtras?: CropHeadExtras;
  backbone?: string;
  vit?: { decoder?: string };
  cropSize?: number | null;
  maxStride?: number | null;
  outputStride?: number;
};

/** The SimCC decoder applies only to a `pretrained` backbone. */
const decoderOf = (hp: GateHyperparams) => (hp.backbone === "pretrained" ? hp.vit?.decoder : undefined);
const hpOf = (c: GateConfig): GateHyperparams => (c.hyperparams && typeof c.hyperparams === "object" ? (c.hyperparams as GateHyperparams) : {});

/**
 * Why `version` of sleap-nn can't train this pipeline's configs, or null.
 * An unknown version passes (the caller decides how to treat that).
 */
export function trainingFeatureVersionProblem(opts: {
  modelType: string;
  configs: ReadonlyArray<GateConfig>;
  version: string | null | undefined;
}): string | null {
  if (opts.modelType === "embedding" && opts.configs.some((c) => !c.reuse)) {
    const problem = embeddingVersionProblem(opts.version);
    if (problem) return problem;
  }
  for (const c of opts.configs) {
    if (c.reuse) continue;
    const hp = hpOf(c);
    const problem = cropHeadExtrasVersionProblem(hp.cropExtras, decoderOf(hp), opts.version);
    if (problem) return problem;
  }
  return null;
}

/** What blocks training this pipeline's configs regardless of version (settings sleap-nn refuses), or null. */
export function trainingFeatureSettingsProblem(opts: {
  modelType: string;
  configs: ReadonlyArray<GateConfig>;
}): string | null {
  if (opts.modelType === "embedding") {
    for (const c of opts.configs) {
      const hp = hpOf(c);
      if (c.reuse || !hp.embedding) continue;
      const problem = embeddingProblems(hp.embedding, { dataPipeline: hp.dataPipeline })[0];
      if (problem) return problem;
    }
  }
  for (const c of opts.configs) {
    if (c.reuse) continue;
    const hp = hpOf(c);
    if (!hp.cropExtras) continue;
    const problem = cropHeadExtrasProblems(hp.cropExtras, {
      simcc: simccVariant(decoderOf(hp)),
      cropSize: hp.cropSize,
      // A pretrained backbone pads to its own max stride (32).
      maxStride: hp.backbone === "pretrained" ? 32 : hp.maxStride,
      outputStride: hp.outputStride,
    })[0];
    if (problem) return problem;
  }
  return null;
}
