/** Export Clips H.264 encoder settings: rate control, level/profile, ffmpeg wording, migration. */

import { describe, it, expect } from "../bun-test";
import {
  CLIP_BITRATE_MAX_MBPS,
  DEFAULT_CLIP_ENCODE_OPTIONS,
  DEFAULT_CLIP_QP,
  LEGACY_CLIP_QUALITY_QP,
  clipBitrateForQp,
  clipCodecString,
  clipEncoderSettings,
  clipFfmpegEquivalent,
  clipH264Level,
  describeClipEncoderSettings,
  formatBitrate,
  formatH264Level,
  migrateClipEncodeOptions,
  sanitizeClipEncodeOptions,
  type ClipEncodeOptions,
} from "@/lib/clipEncode";

const opts = (patch: Partial<ClipEncodeOptions> = {}): ClipEncodeOptions => ({
  ...DEFAULT_CLIP_ENCODE_OPTIONS,
  ...patch,
});
const out = { width: 1280, height: 1280 };

describe("defaults", () => {
  it("encode at a constant QP 20, High profile, 2 s key frames, automatic encoder", () => {
    expect(DEFAULT_CLIP_ENCODE_OPTIONS).toMatchObject({
      rateControl: "qp",
      qp: 20,
      profile: "high",
      keyFrameInterval: 2,
      hardwareAcceleration: "no-preference",
    });
  });
});

describe("clipBitrateForQp", () => {
  it("follows the pixel rate, so a faster clip gets proportionally more bits", () => {
    const at30 = clipBitrateForQp(20, 1024, 1024, 30);
    const at100 = clipBitrateForQp(20, 1024, 1024, 100);
    expect(at30).toBe(6_291_000); // 0.2 bit/px/frame
    expect(at100 / at30).toBeCloseTo(100 / 30, 2);
  });

  it("halves every +5 QP (the old Quality presets' 0.4 / 0.2 / 0.1 / 0.05 bit/px)", () => {
    const b = (qp: number) => clipBitrateForQp(qp, 640, 480, 30);
    expect(b(15)).toBe(3_686_000);
    expect(b(20)).toBe(1_843_000);
    expect(b(25)).toBe(922_000);
    expect(b(30)).toBe(461_000);
  });

  it("is clamped", () => {
    expect(clipBitrateForQp(0, 8000, 8000, 240)).toBe(CLIP_BITRATE_MAX_MBPS * 1e6);
    expect(clipBitrateForQp(51, 16, 16, 1)).toBe(100_000);
  });
});

describe("clipH264Level", () => {
  it("is the lowest level that fits frame size, macroblock rate and bitrate", () => {
    expect(clipH264Level(1920, 1080, 30, 8e6)).toBe(40);
    expect(clipH264Level(1280, 720, 30, 5e6)).toBe(31);
    expect(clipH264Level(640, 480, 30, 2e6)).toBe(30);
    // 1080p at 60 fps needs 4.2 for the macroblock rate alone.
    expect(clipH264Level(1920, 1080, 60, 8e6)).toBe(42);
    // A high bitrate raises it.
    expect(clipH264Level(1920, 1080, 30, 40e6)).toBe(41);
  });

  it("formats and builds the codec string", () => {
    expect(formatH264Level(40)).toBe("4.0");
    expect(formatH264Level(31)).toBe("3.1");
    expect(clipCodecString("high", 40)).toBe("avc1.640028");
    expect(clipCodecString("main", 31)).toBe("avc1.4d001f");
    expect(clipCodecString("baseline", 30)).toBe("avc1.42001e");
  });
});

describe("clipEncoderSettings", () => {
  it("holds a constant QP where the encoder takes one", () => {
    const s = clipEncoderSettings(opts({ qp: 18 }), out, 28, true);
    expect(s).toMatchObject({ bitrateMode: "quantizer", quantizer: 18, qpAsBitrate: null, profile: "high" });
    expect(s.codec).toBe(clipCodecString("high", s.level));
    expect(describeClipEncoderSettings(s)).toBe(`Constant QP 18, High ${formatH264Level(s.level)}`);
  });

  it("turns the QP into the bitrate it needs where the encoder takes none", () => {
    const s = clipEncoderSettings(opts({ qp: 25, bitrateMode: "constant" }), out, 28, false);
    expect(s).toMatchObject({ bitrateMode: "variable", quantizer: null, qpAsBitrate: 25 });
    expect(s.bitrate).toBe(clipBitrateForQp(25, out.width, out.height, 28));
  });

  it("passes a typed bitrate, mode, key frames, encoder and profile through", () => {
    const s = clipEncoderSettings(
      opts({
        rateControl: "bitrate",
        bitrateMbps: 20,
        bitrateMode: "constant",
        keyFrameInterval: 0,
        hardwareAcceleration: "prefer-software",
        profile: "main",
      }),
      out,
      28,
      true
    );
    expect(s).toEqual({
      codec: clipCodecString("main", 40),
      profile: "main",
      level: 40,
      bitrate: 20_000_000,
      bitrateMode: "constant",
      quantizer: null,
      qpAsBitrate: null,
      keyFrameInterval: 0,
      hardwareAcceleration: "prefer-software",
    });
    expect(describeClipEncoderSettings(s)).toBe("CBR 20 Mbit/s, Main 4.0");
  });

  it("uses the fallback profile it's given when the chosen one isn't supported", () => {
    const s = clipEncoderSettings(opts({ profile: "high" }), out, 30, true, "baseline");
    expect(s.profile).toBe("baseline");
    expect(s.codec.startsWith("avc1.4200")).toBe(true);
  });
});

describe("clipFfmpegEquivalent", () => {
  it("spells the settings as ffmpeg/libx264 options", () => {
    const o = { width: 1024, height: 1024 };
    expect(clipFfmpegEquivalent(clipEncoderSettings(opts(), o, 30, true), o, 30)).toBe(
      "-c:v libx264 -profile:v high -level 3.2 -qp 20 -g 60 -r 30 -pix_fmt yuv420p -s 1024x1024"
    );
    const vbr = clipEncoderSettings(opts({ rateControl: "bitrate", bitrateMbps: 2.5, keyFrameInterval: 0 }), o, 25, true);
    expect(clipFfmpegEquivalent(vbr, o, 25)).toContain("-b:v 2.5M -g 1 -r 25");
    const cbr = clipEncoderSettings(opts({ rateControl: "bitrate", bitrateMbps: 0.75, bitrateMode: "constant" }), o, 30, true);
    expect(clipFfmpegEquivalent(cbr, o, 30)).toContain("-b:v 750k -maxrate 750k -bufsize 750k");
  });
});

describe("sanitizeClipEncodeOptions", () => {
  it("keeps valid options and repairs hand-edited or unknown values", () => {
    expect(sanitizeClipEncodeOptions(opts({ qp: 18, profile: "baseline" }))).toEqual(
      opts({ qp: 18, profile: "baseline" })
    );
    expect(sanitizeClipEncodeOptions(undefined)).toEqual(DEFAULT_CLIP_ENCODE_OPTIONS);
    expect(
      sanitizeClipEncodeOptions({
        rateControl: "crf",
        bitrateMbps: 1e9,
        bitrateMode: "vbr",
        qp: 70.4,
        keyFrameInterval: -3,
        hardwareAcceleration: "gpu",
        profile: "high444",
      })
    ).toEqual({
      rateControl: "qp",
      qp: 51,
      bitrateMbps: CLIP_BITRATE_MAX_MBPS,
      bitrateMode: "variable",
      keyFrameInterval: 0,
      hardwareAcceleration: "no-preference",
      profile: "high",
    });
  });
});

describe("migrateClipEncodeOptions (stored Quality preset → explicit settings)", () => {
  const oldDefault = {
    rateControl: "quality",
    bitrateMbps: 10,
    bitrateMode: "variable",
    qp: 20,
    keyFrameInterval: 2,
    hardwareAcceleration: "no-preference",
  };

  it("turns each preset into its quantizer, keeping the other options", () => {
    for (const [quality, qp] of Object.entries(LEGACY_CLIP_QUALITY_QP)) {
      expect(
        migrateClipEncodeOptions({ ...oldDefault, keyFrameInterval: 5, hardwareAcceleration: "prefer-hardware" }, quality)
      ).toEqual(opts({ rateControl: "qp", qp, keyFrameInterval: 5, hardwareAcceleration: "prefer-hardware" }));
    }
  });

  it("encodes exactly what the preset did, with or without encoder QP support", () => {
    const old = { low: [30, 0.05], medium: [25, 0.1], high: [20, 0.2], "very-high": [15, 0.4] } as const;
    for (const [quality, [qp, bpp]] of Object.entries(old)) {
      const o = migrateClipEncodeOptions(oldDefault, quality);
      expect(clipEncoderSettings(o, out, 30, true)).toMatchObject({ bitrateMode: "quantizer", quantizer: qp });
      const noQp = clipEncoderSettings(o, out, 30, false);
      expect(noQp.bitrateMode).toBe("variable");
      expect(noQp.bitrate).toBe(Math.round((bpp * out.width * out.height * 30) / 1e3) * 1e3);
    }
  });

  it("uses High's quantizer when no preset was stored", () => {
    expect(migrateClipEncodeOptions(oldDefault, undefined)).toEqual(opts({ qp: LEGACY_CLIP_QUALITY_QP.high }));
    expect(migrateClipEncodeOptions(oldDefault, "ultra")).toEqual(opts({ qp: DEFAULT_CLIP_QP }));
  });

  it("applies a preset stored before the advanced options existed", () => {
    expect(migrateClipEncodeOptions(undefined, "low")).toEqual(opts({ qp: 30 }));
    expect(migrateClipEncodeOptions(undefined, undefined)).toEqual(DEFAULT_CLIP_ENCODE_OPTIONS);
  });

  it("keeps a typed QP or bitrate as they were", () => {
    expect(migrateClipEncodeOptions({ ...oldDefault, rateControl: "qp", qp: 12 }, "low")).toEqual(
      opts({ rateControl: "qp", qp: 12 })
    );
    expect(
      migrateClipEncodeOptions({ ...oldDefault, rateControl: "bitrate", bitrateMbps: 7, bitrateMode: "constant" }, "high")
    ).toEqual(opts({ rateControl: "bitrate", bitrateMbps: 7, bitrateMode: "constant" }));
  });

  it("leaves today's options alone", () => {
    const today = opts({ qp: 23, profile: "main" });
    expect(migrateClipEncodeOptions(today, "low")).toEqual(today);
  });
});

describe("formatBitrate", () => {
  it("reads naturally", () => {
    expect(formatBitrate(850_000)).toBe("850 kbit/s");
    expect(formatBitrate(6_291_000)).toBe("6.3 Mbit/s");
    expect(formatBitrate(12_400_000)).toBe("12 Mbit/s");
  });
});
