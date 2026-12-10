/**
 * Clip export encoder settings — the Quality preset and the dialog's advanced
 * Encoding options, resolved into what the H.264 encoder is configured with.
 * Pure and dependency-free (type imports only), so the app store can persist
 * and sanitize the options without loading the export pipeline.
 */

import type { ClipQuality, OutputDimensions } from "@/lib/videoExport";

/**
 * Bits per pixel per frame for each {@link ClipQuality}. The bitrate follows
 * the clip's pixel rate (width × height × fps), so a 100 fps clip gets ~3×
 * the bits of the same clip at 30 fps. mediabunny's presets, used before,
 * ignored the frame rate and gave a 1024² clip ~3 Mbps at "high" whatever its
 * fps: fast-moving animals broke into blocks and the overlay with them.
 */
export const CLIP_QUALITY_BPP: Record<ClipQuality, number> = {
  low: 0.05,
  medium: 0.1,
  high: 0.2,
  "very-high": 0.4,
};

/**
 * Constant-quality quantizer (H.264 QP, 0–51, lower is better) for each
 * {@link ClipQuality}, used where the encoder supports per-frame QP. The
 * closest thing WebCodecs has to PyQt's CRF: every frame gets the same quality,
 * fast motion included. Bitrate targets can't promise that — NVIDIA's encoder
 * in WebView2 measured the same ~1.3 Mbit/s for a 1024² clip at targets from
 * 3 to 10 Mbit/s, VBR and CBR alike.
 */
export const CLIP_QUALITY_QP: Record<ClipQuality, number> = {
  low: 30,
  medium: 25,
  high: 20,
  "very-high": 15,
};

/**
 * How the encoder's rate is chosen: from the Quality preset (constant quality
 * where supported, else a bitrate), a typed bitrate, or a typed quantizer.
 */
export type ClipRateControl = "quality" | "bitrate" | "qp";
export type ClipBitrateMode = "variable" | "constant";
export type ClipHardwareAcceleration = "no-preference" | "prefer-hardware" | "prefer-software";

/** The Export Clips dialog's advanced encoder options (all clips). */
export interface ClipEncodeOptions {
  rateControl: ClipRateControl;
  /** Target bitrate in Mbit/s, used when `rateControl` is "bitrate". */
  bitrateMbps: number;
  bitrateMode: ClipBitrateMode;
  /** H.264 quantizer (0–51), used when `rateControl` is "qp". */
  qp: number;
  /** Seconds between key frames; 0 makes every frame a key frame. */
  keyFrameInterval: number;
  hardwareAcceleration: ClipHardwareAcceleration;
}

export const CLIP_BITRATE_MIN_MBPS = 0.1;
export const CLIP_BITRATE_MAX_MBPS = 200;
export const CLIP_KEYFRAME_MAX_S = 60;
export const CLIP_QP_MIN = 0;
export const CLIP_QP_MAX = 51;

export const DEFAULT_CLIP_ENCODE_OPTIONS: ClipEncodeOptions = {
  rateControl: "quality",
  bitrateMbps: 10,
  bitrateMode: "variable",
  qp: CLIP_QUALITY_QP.high,
  keyFrameInterval: 2,
  hardwareAcceleration: "no-preference",
};

const RATE_CONTROLS: readonly ClipRateControl[] = ["quality", "bitrate", "qp"];
const BITRATE_MODES: readonly ClipBitrateMode[] = ["variable", "constant"];
const HW_ACCEL: readonly ClipHardwareAcceleration[] = [
  "no-preference",
  "prefer-hardware",
  "prefer-software",
];

const clampNum = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

/**
 * Coerce stored or typed encoder options into valid ones: unknown choices fall
 * back to the default, numbers are clamped into range. Pure.
 */
export function sanitizeClipEncodeOptions(raw: unknown): ClipEncodeOptions {
  const d = DEFAULT_CLIP_ENCODE_OPTIONS;
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    rateControl: pick(r.rateControl, RATE_CONTROLS, d.rateControl),
    bitrateMbps: clampNum(r.bitrateMbps, CLIP_BITRATE_MIN_MBPS, CLIP_BITRATE_MAX_MBPS, d.bitrateMbps),
    bitrateMode: pick(r.bitrateMode, BITRATE_MODES, d.bitrateMode),
    qp: Math.round(clampNum(r.qp, CLIP_QP_MIN, CLIP_QP_MAX, d.qp)),
    keyFrameInterval: clampNum(r.keyFrameInterval, 0, CLIP_KEYFRAME_MAX_S, d.keyFrameInterval),
    hardwareAcceleration: pick(r.hardwareAcceleration, HW_ACCEL, d.hardwareAcceleration),
  };
}

/**
 * The encoder's target bitrate (bit/s) for a clip of `width`×`height` at `fps`:
 * the Quality preset's bits per pixel per frame, or the typed bitrate. Kept
 * within [{@link CLIP_BITRATE_MIN_MBPS}, {@link CLIP_BITRATE_MAX_MBPS}] Mbit/s.
 * In constant-quality mode it only picks the H.264 level. Pure.
 */
export function clipTargetBitrate(
  quality: ClipQuality,
  options: Pick<ClipEncodeOptions, "rateControl" | "bitrateMbps">,
  width: number,
  height: number,
  fps: number
): number {
  const mbps =
    options.rateControl === "bitrate"
      ? options.bitrateMbps
      : (CLIP_QUALITY_BPP[quality] * Math.max(1, width * height) * Math.max(1, fps)) / 1e6;
  const clamped = Math.min(CLIP_BITRATE_MAX_MBPS, Math.max(CLIP_BITRATE_MIN_MBPS, mbps));
  return Math.round(clamped * 1000) * 1000;
}

/** What the encoder is configured with for one clip (see {@link clipEncoderSettings}). */
export interface ClipEncoderSettings {
  /** Target bitrate, bit/s (in quantizer mode, only used to pick the H.264 level). */
  bitrate: number;
  bitrateMode: ClipBitrateMode | "quantizer";
  /** Per-frame H.264 QP when `bitrateMode` is "quantizer". */
  quantizer: number | null;
  /** Seconds between key frames (0 = every frame). */
  keyFrameInterval: number;
  hardwareAcceleration: ClipHardwareAcceleration;
}

/**
 * Resolve the dialog's Quality + advanced options into one clip's encoder
 * settings. `qpSupported` says whether this encoder takes a per-frame
 * quantizer (WebCodecs `bitrateMode: "quantizer"`); without it, the Quality
 * preset falls back to a bitrate and a typed QP can't be used. Pure.
 */
export function clipEncoderSettings(
  quality: ClipQuality,
  options: ClipEncodeOptions,
  output: OutputDimensions,
  fps: number,
  qpSupported: boolean
): ClipEncoderSettings {
  // A typed QP on an encoder without QP falls back to the typed bitrate (the
  // dialog shows the bitrate fields then).
  const rateControl: ClipRateControl =
    options.rateControl === "qp" && !qpSupported ? "bitrate" : options.rateControl;
  const base = {
    bitrate: clipTargetBitrate(quality, { ...options, rateControl }, output.width, output.height, fps),
    keyFrameInterval: options.keyFrameInterval,
    hardwareAcceleration: options.hardwareAcceleration,
  };
  if (rateControl === "qp") return { ...base, bitrateMode: "quantizer", quantizer: options.qp };
  if (rateControl === "quality") {
    return qpSupported
      ? { ...base, bitrateMode: "quantizer", quantizer: CLIP_QUALITY_QP[quality] }
      : { ...base, bitrateMode: "variable", quantizer: null };
  }
  return { ...base, bitrateMode: options.bitrateMode, quantizer: null };
}

/** One line for the dialog: what the encoder will be asked for. Pure. */
export function describeClipEncoderSettings(s: ClipEncoderSettings): string {
  return s.bitrateMode === "quantizer"
    ? `Constant quality, QP ${s.quantizer}`
    : `${s.bitrateMode === "constant" ? "Constant" : "Variable"} bitrate, ${formatBitrate(s.bitrate)}`;
}

/** "12.4 Mbit/s" / "850 kbit/s" for the dialog. Pure. */
export function formatBitrate(bps: number): string {
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(bps >= 1e7 ? 0 : 1)} Mbit/s`;
  return `${Math.round(bps / 1e3)} kbit/s`;
}
