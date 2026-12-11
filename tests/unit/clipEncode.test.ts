/** Export Clips encoder settings: Quality → QP / bitrate, and the Advanced options. */

import { describe, it, expect } from "../bun-test";
import {
  CLIP_BITRATE_MAX_MBPS,
  CLIP_QUALITY_QP,
  DEFAULT_CLIP_ENCODE_OPTIONS,
  clipEncoderSettings,
  clipTargetBitrate,
  describeClipEncoderSettings,
  formatBitrate,
  sanitizeClipEncodeOptions,
  type ClipEncodeOptions,
} from "@/lib/clipEncode";

const opts = (patch: Partial<ClipEncodeOptions> = {}): ClipEncodeOptions => ({
  ...DEFAULT_CLIP_ENCODE_OPTIONS,
  ...patch,
});
const out = { width: 1280, height: 1280 };

describe("clipTargetBitrate", () => {
  it("follows the pixel rate, so a faster clip gets proportionally more bits", () => {
    const at30 = clipTargetBitrate("high", opts(), 1024, 1024, 30);
    const at100 = clipTargetBitrate("high", opts(), 1024, 1024, 100);
    expect(at30).toBe(6_291_000); // 0.2 bit/px/frame
    expect(at100 / at30).toBeCloseTo(100 / 30, 2);
  });

  it("steps up with the preset", () => {
    const b = (q: "low" | "medium" | "high" | "very-high") => clipTargetBitrate(q, opts(), 640, 480, 30);
    expect(b("low") < b("medium") && b("medium") < b("high") && b("high") < b("very-high")).toBe(true);
  });

  it("uses the typed bitrate in bitrate mode, clamped", () => {
    expect(clipTargetBitrate("low", opts({ rateControl: "bitrate", bitrateMbps: 12.5 }), 10, 10, 1)).toBe(12_500_000);
    expect(clipTargetBitrate("very-high", opts(), 8000, 8000, 240)).toBe(CLIP_BITRATE_MAX_MBPS * 1e6);
  });
});

describe("clipEncoderSettings", () => {
  it("holds a constant QP for the Quality preset where the encoder supports it", () => {
    const s = clipEncoderSettings("high", opts(), out, 28, true);
    expect(s).toMatchObject({ bitrateMode: "quantizer", quantizer: CLIP_QUALITY_QP.high });
    expect(describeClipEncoderSettings(s)).toBe(`Constant quality, QP ${CLIP_QUALITY_QP.high}`);
    expect(clipEncoderSettings("low", opts(), out, 28, true).quantizer).toBeGreaterThan(s.quantizer!);
  });

  it("falls back to a variable bitrate from the preset without QP support", () => {
    const s = clipEncoderSettings("high", opts({ bitrateMode: "constant" }), out, 28, false);
    expect(s).toMatchObject({ bitrateMode: "variable", quantizer: null });
    expect(s.bitrate).toBe(clipTargetBitrate("high", opts(), out.width, out.height, 28));
  });

  it("uses a typed QP, or the typed bitrate when the encoder has no QP", () => {
    const typed = opts({ rateControl: "qp", qp: 12, bitrateMbps: 7, bitrateMode: "constant" });
    expect(clipEncoderSettings("high", typed, out, 28, true)).toMatchObject({ bitrateMode: "quantizer", quantizer: 12 });
    expect(clipEncoderSettings("high", typed, out, 28, false)).toMatchObject({
      bitrateMode: "constant",
      bitrate: 7_000_000,
      quantizer: null,
    });
  });

  it("passes the bitrate mode, key frames and encoder choice through in bitrate mode", () => {
    const s = clipEncoderSettings(
      "high",
      opts({ rateControl: "bitrate", bitrateMbps: 20, bitrateMode: "constant", keyFrameInterval: 0, hardwareAcceleration: "prefer-software" }),
      out,
      28,
      true
    );
    expect(s).toEqual({
      bitrate: 20_000_000,
      bitrateMode: "constant",
      quantizer: null,
      keyFrameInterval: 0,
      hardwareAcceleration: "prefer-software",
    });
    expect(describeClipEncoderSettings(s)).toBe("Constant bitrate, 20 Mbit/s");
  });
});

describe("sanitizeClipEncodeOptions", () => {
  it("keeps valid options and repairs hand-edited or unknown values", () => {
    expect(sanitizeClipEncodeOptions(opts({ rateControl: "qp", qp: 18 }))).toEqual(opts({ rateControl: "qp", qp: 18 }));
    expect(sanitizeClipEncodeOptions(undefined)).toEqual(DEFAULT_CLIP_ENCODE_OPTIONS);
    expect(
      sanitizeClipEncodeOptions({
        rateControl: "crf",
        bitrateMbps: 1e9,
        bitrateMode: "vbr",
        qp: 70.4,
        keyFrameInterval: -3,
        hardwareAcceleration: "gpu",
      })
    ).toEqual({
      rateControl: "quality",
      bitrateMbps: CLIP_BITRATE_MAX_MBPS,
      bitrateMode: "variable",
      qp: 51,
      keyFrameInterval: 0,
      hardwareAcceleration: "no-preference",
    });
  });
});

describe("formatBitrate", () => {
  it("reads naturally", () => {
    expect(formatBitrate(850_000)).toBe("850 kbit/s");
    expect(formatBitrate(6_291_000)).toBe("6.3 Mbit/s");
    expect(formatBitrate(12_400_000)).toBe("12 Mbit/s");
  });
});
