/**
 * Clip export H.264 encoder settings: the Export Clips dialog's encoding
 * options, resolved into what the encoder is configured with.
 * Pure and dependency-free (type imports only), so the app store can persist,
 * sanitize and migrate the options without loading the export pipeline.
 *
 * Clips are encoded with WebCodecs (through mediabunny), not ffmpeg: in the
 * browser and in the desktop WebView alike. So the options are the ones a
 * WebCodecs H.264 encoder honors, named after the ffmpeg options they match:
 *
 * | Option               | ffmpeg            | WebCodecs                          |
 * |----------------------|-------------------|------------------------------------|
 * | constant quantizer   | `-qp`             | `bitrateMode: "quantizer"` + per-frame `avc.quantizer` |
 * | target bitrate       | `-b:v`            | `bitrate`                          |
 * | VBR / CBR            | (CBR: `-maxrate = -b:v`) | `bitrateMode`               |
 * | key-frame interval   | `-g` (in frames)  | key frames forced every N seconds  |
 * | profile              | `-profile:v`      | the `avc1.PPCCLL` codec string     |
 * | level (automatic)    | `-level`          | the `avc1.PPCCLL` codec string     |
 * | encoder              | `h264_videotoolbox` / `libopenh264` … | `hardwareAcceleration` |
 *
 * What WebCodecs can't do (so isn't offered): CRF (`-crf`; the closest is the
 * constant quantizer above), `-preset` / `-tune`, B-frames (`-bf`), `-maxrate`
 * / `-bufsize`, and pixel formats other than 8-bit 4:2:0 (`-pix_fmt yuv420p`).
 */

/**
 * How the encoder's rate is chosen: a constant quantizer (every frame gets the
 * same quality, fast motion included) or a target bitrate.
 */
export type ClipRateControl = "qp" | "bitrate";
export type ClipBitrateMode = "variable" | "constant";
export type ClipHardwareAcceleration = "no-preference" | "prefer-hardware" | "prefer-software";
/** H.264 profile (`-profile:v`). */
export type ClipH264Profile = "high" | "main" | "baseline";

/** The Export Clips dialog's encoder options (all clips). */
export interface ClipEncodeOptions {
  rateControl: ClipRateControl;
  /** H.264 quantizer (0–51, lower is sharper and larger), used when `rateControl` is "qp". */
  qp: number;
  /** Target bitrate in Mbit/s, used when `rateControl` is "bitrate". */
  bitrateMbps: number;
  bitrateMode: ClipBitrateMode;
  /** Seconds between key frames; 0 makes every frame a key frame. */
  keyFrameInterval: number;
  hardwareAcceleration: ClipHardwareAcceleration;
  profile: ClipH264Profile;
}

export const CLIP_BITRATE_MIN_MBPS = 0.1;
export const CLIP_BITRATE_MAX_MBPS = 200;
export const CLIP_KEYFRAME_MAX_S = 60;
export const CLIP_QP_MIN = 0;
export const CLIP_QP_MAX = 51;

/**
 * Default quantizer: visually clean for pose overlays on fast-moving animals
 * (x264's default CRF is 23; a constant QP needs a little lower to match it).
 */
export const DEFAULT_CLIP_QP = 20;

export const DEFAULT_CLIP_ENCODE_OPTIONS: ClipEncodeOptions = {
  rateControl: "qp",
  qp: DEFAULT_CLIP_QP,
  bitrateMbps: 10,
  bitrateMode: "variable",
  keyFrameInterval: 2,
  hardwareAcceleration: "no-preference",
  profile: "high",
};

const RATE_CONTROLS: readonly ClipRateControl[] = ["qp", "bitrate"];
const BITRATE_MODES: readonly ClipBitrateMode[] = ["variable", "constant"];
const HW_ACCEL: readonly ClipHardwareAcceleration[] = [
  "no-preference",
  "prefer-hardware",
  "prefer-software",
];
export const CLIP_H264_PROFILES: readonly ClipH264Profile[] = ["high", "main", "baseline"];

/** `profile_idc` for each profile, the first byte of the `avc1.PPCCLL` codec string. */
const PROFILE_IDC: Record<ClipH264Profile, number> = { baseline: 0x42, main: 0x4d, high: 0x64 };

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
    qp: Math.round(clampNum(r.qp, CLIP_QP_MIN, CLIP_QP_MAX, d.qp)),
    bitrateMbps: clampNum(r.bitrateMbps, CLIP_BITRATE_MIN_MBPS, CLIP_BITRATE_MAX_MBPS, d.bitrateMbps),
    bitrateMode: pick(r.bitrateMode, BITRATE_MODES, d.bitrateMode),
    keyFrameInterval: clampNum(r.keyFrameInterval, 0, CLIP_KEYFRAME_MAX_S, d.keyFrameInterval),
    hardwareAcceleration: pick(r.hardwareAcceleration, HW_ACCEL, d.hardwareAcceleration),
    profile: pick(r.profile, CLIP_H264_PROFILES, d.profile),
  };
}

/** The Quality presets earlier builds stored (`clipExportQuality`). */
export type LegacyClipQuality = "low" | "medium" | "high" | "very-high";

/** The quantizer each legacy Quality preset encoded with. */
export const LEGACY_CLIP_QUALITY_QP: Record<LegacyClipQuality, number> = {
  low: 30,
  medium: 25,
  high: 20,
  "very-high": 15,
};

/**
 * Options stored by an earlier build → today's. The Quality preset becomes its
 * quantizer: rate control "quality" (or no stored options at all) turns into
 * "qp" at the preset's QP, which is what the preset encoded with. Where the
 * encoder takes no QP, {@link clipBitrateForQp} gives the same bitrate the
 * preset did. Anything already in today's shape passes through. Pure.
 */
export function migrateClipEncodeOptions(rawOptions: unknown, rawQuality: unknown): ClipEncodeOptions {
  const r = (rawOptions && typeof rawOptions === "object" ? rawOptions : null) as Record<string, unknown> | null;
  const quality =
    typeof rawQuality === "string" && rawQuality in LEGACY_CLIP_QUALITY_QP
      ? (rawQuality as LegacyClipQuality)
      : null;
  if (r && r.rateControl !== "quality") return sanitizeClipEncodeOptions(r);
  if (!r && !quality) return { ...DEFAULT_CLIP_ENCODE_OPTIONS };
  return sanitizeClipEncodeOptions({
    ...(r ?? {}),
    rateControl: "qp",
    qp: LEGACY_CLIP_QUALITY_QP[quality ?? "high"],
  });
}

/**
 * Bits per pixel per frame a quantizer typically needs: 0.2 at QP 20, halving
 * every +5 (QP 15 / 25 / 30 → 0.4 / 0.1 / 0.05). Pure.
 */
export function clipBitsPerPixelForQp(qp: number): number {
  return 0.2 * Math.pow(2, (DEFAULT_CLIP_QP - qp) / 5);
}

/**
 * The bitrate (bit/s) a quantizer typically needs for a clip of
 * `width`×`height` at `fps`, kept within [{@link CLIP_BITRATE_MIN_MBPS},
 * {@link CLIP_BITRATE_MAX_MBPS}] Mbit/s. Used where the encoder takes no QP
 * (it's then the target), and to pick the H.264 level. Following the pixel
 * rate means a 100 fps clip gets ~3× the bits of the same clip at 30 fps. Pure.
 */
export function clipBitrateForQp(qp: number, width: number, height: number, fps: number): number {
  return clampBitrate(
    (clipBitsPerPixelForQp(qp) * Math.max(1, width * height) * Math.max(1, fps)) / 1e6
  );
}

function clampBitrate(mbps: number): number {
  const clamped = Math.min(CLIP_BITRATE_MAX_MBPS, Math.max(CLIP_BITRATE_MIN_MBPS, mbps));
  return Math.round(clamped * 1000) * 1000;
}

/**
 * H.264 levels (Table A-1): max macroblocks per second, per frame, and max
 * bitrate (bit/s, the Baseline/Main figure; High allows 1.25×, which we don't
 * count, so the level never comes out lower than it needs to).
 */
const H264_LEVELS: readonly { idc: number; mbps: number; fs: number; br: number }[] = [
  { idc: 10, mbps: 1485, fs: 99, br: 64e3 },
  { idc: 11, mbps: 3000, fs: 396, br: 192e3 },
  { idc: 12, mbps: 6000, fs: 396, br: 384e3 },
  { idc: 13, mbps: 11880, fs: 396, br: 768e3 },
  { idc: 20, mbps: 11880, fs: 396, br: 2e6 },
  { idc: 21, mbps: 19800, fs: 792, br: 4e6 },
  { idc: 22, mbps: 20250, fs: 1620, br: 4e6 },
  { idc: 30, mbps: 40500, fs: 1620, br: 10e6 },
  { idc: 31, mbps: 108000, fs: 3600, br: 14e6 },
  { idc: 32, mbps: 216000, fs: 5120, br: 20e6 },
  { idc: 40, mbps: 245760, fs: 8192, br: 20e6 },
  { idc: 41, mbps: 245760, fs: 8192, br: 50e6 },
  { idc: 42, mbps: 522240, fs: 8704, br: 50e6 },
  { idc: 50, mbps: 589824, fs: 22080, br: 135e6 },
  { idc: 51, mbps: 983040, fs: 36864, br: 240e6 },
  { idc: 52, mbps: 2073600, fs: 36864, br: 240e6 },
  { idc: 60, mbps: 4177920, fs: 139264, br: 240e6 },
  { idc: 61, mbps: 8355840, fs: 139264, br: 480e6 },
  { idc: 62, mbps: 16711680, fs: 139264, br: 800e6 },
];

/**
 * The lowest H.264 level (`level_idc`, e.g. 40 for 4.0) that fits a clip's
 * frame size, macroblock rate and bitrate — what ffmpeg/x264 pick when
 * `-level` isn't given. Pure.
 */
export function clipH264Level(width: number, height: number, fps: number, bitrate: number): number {
  const fs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = fs * Math.max(1, fps);
  const fit = H264_LEVELS.find((l) => fs <= l.fs && mbps <= l.mbps && bitrate <= l.br);
  return (fit ?? H264_LEVELS[H264_LEVELS.length - 1]).idc;
}

/** "4.0" / "3.1" for a `level_idc`. Pure. */
export function formatH264Level(idc: number): string {
  return `${Math.floor(idc / 10)}.${idc % 10}`;
}

/** The WebCodecs codec string for a profile and level, e.g. `avc1.640028`. Pure. */
export function clipCodecString(profile: ClipH264Profile, levelIdc: number): string {
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `avc1.${hex(PROFILE_IDC[profile])}00${hex(levelIdc)}`;
}

/** What the encoder is configured with for one clip (see {@link clipEncoderSettings}). */
export interface ClipEncoderSettings {
  /** WebCodecs codec string (`avc1.PPCCLL`): profile and level. */
  codec: string;
  profile: ClipH264Profile;
  /** `level_idc` (e.g. 40 for level 4.0). */
  level: number;
  /** Target bitrate, bit/s (in quantizer mode, only used to pick the level). */
  bitrate: number;
  bitrateMode: ClipBitrateMode | "quantizer";
  /** Per-frame H.264 QP when `bitrateMode` is "quantizer". */
  quantizer: number | null;
  /**
   * The quantizer that set the bitrate when one was asked for but the encoder
   * takes no QP (the bitrate is then {@link clipBitrateForQp}); else null.
   */
  qpAsBitrate: number | null;
  /** Seconds between key frames (0 = every frame). */
  keyFrameInterval: number;
  hardwareAcceleration: ClipHardwareAcceleration;
}

/**
 * Resolve the dialog's options into one clip's encoder settings.
 * `qpSupported` says whether this encoder takes a per-frame quantizer
 * (WebCodecs `bitrateMode: "quantizer"`); without it, a quantizer becomes the
 * bitrate it typically needs ({@link clipBitrateForQp}). `profile` is the
 * profile to use when the chosen one isn't supported here (the dialog probes
 * them); it defaults to the chosen one. Pure.
 */
export function clipEncoderSettings(
  options: ClipEncodeOptions,
  output: { width: number; height: number },
  fps: number,
  qpSupported: boolean,
  profile: ClipH264Profile = options.profile
): ClipEncoderSettings {
  const qpMode = options.rateControl === "qp";
  const bitrate = qpMode
    ? clipBitrateForQp(options.qp, output.width, output.height, fps)
    : clampBitrate(options.bitrateMbps);
  const level = clipH264Level(output.width, output.height, fps, bitrate);
  const base = {
    codec: clipCodecString(profile, level),
    profile,
    level,
    bitrate,
    keyFrameInterval: options.keyFrameInterval,
    hardwareAcceleration: options.hardwareAcceleration,
  };
  if (qpMode && qpSupported) {
    return { ...base, bitrateMode: "quantizer", quantizer: options.qp, qpAsBitrate: null };
  }
  if (qpMode) return { ...base, bitrateMode: "variable", quantizer: null, qpAsBitrate: options.qp };
  return { ...base, bitrateMode: options.bitrateMode, quantizer: null, qpAsBitrate: null };
}

/** One line for the dialog: what the encoder will be asked for. Pure. */
export function describeClipEncoderSettings(s: ClipEncoderSettings): string {
  const rate =
    s.bitrateMode === "quantizer"
      ? `Constant QP ${s.quantizer}`
      : `${s.bitrateMode === "constant" ? "CBR" : "VBR"} ${formatBitrate(s.bitrate)}`;
  return `${rate}, ${PROFILE_LABEL[s.profile]} ${formatH264Level(s.level)}`;
}

const PROFILE_LABEL: Record<ClipH264Profile, string> = { high: "High", main: "Main", baseline: "Baseline" };

/**
 * The ffmpeg command-line options that would ask libx264 for the same thing,
 * so the settings read in familiar terms (e.g. `-c:v libx264 -profile:v high
 * -level 3.2 -qp 20 -g 60 -r 30 -pix_fmt yuv420p -s 1024x1024`). Pure.
 */
export function clipFfmpegEquivalent(
  s: ClipEncoderSettings,
  output: { width: number; height: number },
  fps: number
): string {
  const rate =
    s.bitrateMode === "quantizer"
      ? `-qp ${s.quantizer}`
      : s.bitrateMode === "constant"
        ? `-b:v ${ffmpegBitrate(s.bitrate)} -maxrate ${ffmpegBitrate(s.bitrate)} -bufsize ${ffmpegBitrate(s.bitrate)}`
        : `-b:v ${ffmpegBitrate(s.bitrate)}`;
  const g = Math.max(1, Math.round(s.keyFrameInterval * fps));
  return [
    "-c:v libx264",
    `-profile:v ${s.profile}`,
    `-level ${formatH264Level(s.level)}`,
    rate,
    `-g ${g}`,
    `-r ${+fps.toFixed(3)}`,
    "-pix_fmt yuv420p",
    `-s ${output.width}x${output.height}`,
  ].join(" ");
}

function ffmpegBitrate(bps: number): string {
  return bps >= 1e6 && bps % 1e5 === 0 ? `${bps / 1e6}M` : `${Math.round(bps / 1e3)}k`;
}

/** "12.4 Mbit/s" / "850 kbit/s" for the dialog. Pure. */
export function formatBitrate(bps: number): string {
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(bps >= 1e7 ? 0 : 1)} Mbit/s`;
  return `${Math.round(bps / 1e3)} kbit/s`;
}
