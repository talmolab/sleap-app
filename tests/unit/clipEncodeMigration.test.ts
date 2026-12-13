/**
 * Saved preferences from builds with Export Clip's Quality preset
 * (`clipExportQuality` + rate control "quality") load as explicit H.264
 * settings that encode the same way, and the old key isn't kept.
 */

import { describe, it, expect, beforeEach } from "../bun-test";
import { useAppStore, PERSISTED_KEYS, type AppState } from "@/stores/appStore";
import { DEFAULT_CLIP_ENCODE_OPTIONS } from "@/lib/clipEncode";

const merge = (p: unknown) =>
  useAppStore.persist.getOptions().merge!(p, useAppStore.getInitialState()) as AppState;

const oldOptions = {
  rateControl: "quality",
  bitrateMbps: 10,
  bitrateMode: "variable",
  qp: 20,
  keyFrameInterval: 2,
  hardwareAcceleration: "no-preference",
};

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
});

describe("loading a saved Quality preset", () => {
  it("turns it into its quantizer", () => {
    const s = merge({ clipExportQuality: "low", clipEncodeOptions: { ...oldOptions, keyFrameInterval: 4 } });
    expect(s.clipEncodeOptions).toEqual({ ...DEFAULT_CLIP_ENCODE_OPTIONS, qp: 30, keyFrameInterval: 4 });
    expect("clipExportQuality" in s).toBe(false);
  });

  it("keeps an explicit bitrate the user had typed", () => {
    const s = merge({
      clipExportQuality: "very-high",
      clipEncodeOptions: { ...oldOptions, rateControl: "bitrate", bitrateMbps: 7 },
    });
    expect(s.clipEncodeOptions).toMatchObject({ rateControl: "bitrate", bitrateMbps: 7, profile: "high" });
  });

  it("keeps the current options when nothing about clips was saved", () => {
    expect(merge({ palette: "alphabet" }).clipEncodeOptions).toEqual(DEFAULT_CLIP_ENCODE_OPTIONS);
  });

  it("no longer saves the preset", () => {
    expect(PERSISTED_KEYS).not.toContain("clipExportQuality" as never);
    expect(PERSISTED_KEYS).toContain("clipEncodeOptions");
  });
});
