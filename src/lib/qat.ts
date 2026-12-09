/**
 * NVFP4 quantization-aware training (sleap-nn >= 0.4.0a3, experimental):
 * `trainer_config.qat` (QATConfig in sleap_nn/config/trainer_config.py,
 * docs/guides/quantization-aware-training.md). The selected linear layers
 * train with the NVFP4 engine's rounding, and each checkpoint saves the
 * activation ranges (`nvfp4_act_amax.json`) that `sleap-nn export --precision
 * nvfp4` reads. The state dict is unchanged, so the model also loads and
 * exports as a plain one.
 */

export interface QatSettings {
  enabled: boolean;
  /** `qat.targets`: module-name globs; `null` = every linear layer of the plain-ViT encoder (what the exporter quantizes). */
  targets: string[] | null;
  /** `qat.amax_ema_decay`: decay of the running activation-amax EMA, in [0, 1). */
  amaxEmaDecay: number;
}

export const DEFAULT_QAT_SETTINGS: QatSettings = { enabled: false, targets: null, amaxEmaDecay: 0.98 };

type Obj = Record<string, unknown>;

export function readQatSettings(trainer: Obj): QatSettings {
  const q = trainer.qat && typeof trainer.qat === "object" ? (trainer.qat as Obj) : null;
  if (!q) return DEFAULT_QAT_SETTINGS;
  const targets = Array.isArray(q.targets) ? q.targets.filter((t): t is string => typeof t === "string") : null;
  return {
    enabled: true,
    targets: targets && targets.length > 0 ? targets : null,
    amaxEmaDecay: typeof q.amax_ema_decay === "number" ? q.amax_ema_decay : DEFAULT_QAT_SETTINGS.amaxEmaDecay,
  };
}

/**
 * Write `trainer_config.qat` (in place). Off, it is cleared only where the
 * config has the key, so a config without QAT stays loadable by sleap-nn
 * 0.4.0a2 and older, which don't know it.
 */
export function writeQatSettings(trainer: Obj, qat: QatSettings): void {
  if (qat.enabled) {
    trainer.qat = {
      format: "nvfp4",
      targets: qat.targets && qat.targets.length > 0 ? qat.targets : null,
      block_size: 16,
      amax_ema_decay: Math.min(0.9999, Math.max(0, qat.amaxEmaDecay)),
    };
  } else if ("qat" in trainer) {
    trainer.qat = null;
  }
}

/** What sleap-nn refuses, or what makes QAT pointless, as messages (empty when fine). */
export function qatProblems(qat: QatSettings, ctx: { plainVit: boolean; gradientCheckpointing: boolean }): string[] {
  if (!qat.enabled) return [];
  const problems: string[] = [];
  if (ctx.gradientCheckpointing) {
    problems.push("Quantization-aware training refuses gradient checkpointing: turn it off.");
  }
  if (!ctx.plainVit && !(qat.targets && qat.targets.length > 0)) {
    problems.push("Without a plain-ViT encoder there are no default layers to quantize: list the layers.");
  }
  return problems;
}
