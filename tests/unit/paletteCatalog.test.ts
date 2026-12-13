/**
 * The palette catalog: every table well-formed, names stable (they're saved in
 * preferences), and lookup past a palette's end or spread over a gradient.
 */

import { describe, it, expect } from "../bun-test";
import {
  PALETTE_INFO,
  PALETTE_KIND_LABELS,
  PALETTES,
  getPaletteColor,
  getPaletteInfo,
  sampleGradient,
  type RGB,
} from "@/lib/colorPalettes";
import { DISPLAY_SETTINGS } from "@/lib/settings/pages/display";
import { formatValue } from "@/lib/settings/registry";

const isChannel = (v: number) => Number.isInteger(v) && v >= 0 && v <= 255;
const isRGB = (c: RGB) => Array.isArray(c) && c.length === 3 && c.every(isChannel);

describe("palette catalog", () => {
  it("keeps every name a saved preference may hold, in the picker's order", () => {
    expect(PALETTE_INFO.map((p) => p.name)).toEqual([
      "standard",
      "five+",
      "alphabet",
      "tableau10",
      "observable10",
      "okabe-ito",
      "tol-bright",
      "tol-vibrant",
      "tol-muted",
      "glasbey",
      "glasbey-light",
      "glasbey-dark",
      "turbo",
      "viridis",
      "rainbow",
    ]);
  });

  it("keeps PyQt SLEAP's three palettes color for color", () => {
    expect(PALETTES.standard).toHaveLength(10);
    expect(PALETTES.standard[0]).toEqual([0, 114, 189]);
    expect(PALETTES.standard[9]).toEqual([128, 128, 0]);
    expect(PALETTES["five+"]).toHaveLength(8);
    expect(PALETTES["five+"][7]).toEqual([153, 153, 153]);
    expect(PALETTES.alphabet).toHaveLength(26);
    expect(PALETTES.alphabet[25]).toEqual([255, 0, 0]);
  });

  it("has well-formed tables", () => {
    for (const p of PALETTE_INFO) {
      expect(p.colors.length).toBeGreaterThan(0);
      expect(p.colors.every(isRGB)).toBe(true);
      expect(p.label.length).toBeGreaterThan(0);
      expect(p.note.length).toBeGreaterThan(0);
      expect(PALETTE_KIND_LABELS[p.kind]).toBeDefined();
      if (p.gradient) {
        expect(p.kind).toBe("gradient");
        expect(p.gradient.stops.length).toBeGreaterThan(1);
        expect(p.gradient.stops.every(isRGB)).toBe(true);
      }
    }
    // The notes count what the tables hold.
    for (const p of PALETTE_INFO.filter((q) => /^\d+/.test(q.note))) {
      expect(p.note.startsWith(String(p.colors.length))).toBe(true);
    }
  });

  it("has no repeated color within a palette", () => {
    for (const p of PALETTE_INFO) {
      const hex = new Set(p.colors.map((c) => c.join(",")));
      expect(hex.size).toBe(p.colors.length);
    }
  });

  it("lists each kind's palettes together, so the picker's groups are whole", () => {
    const kinds = PALETTE_INFO.map((p) => p.kind);
    const runs = kinds.filter((k, i) => i === 0 || kinds[i - 1] !== k);
    expect(new Set(runs).size).toBe(runs.length);
  });

  it("covers 20+ identities, colorblind-safe sets and gradients", () => {
    expect(PALETTE_INFO.filter((p) => p.kind === "many").every((p) => p.colors.length >= 20)).toBe(true);
    expect(PALETTE_INFO.filter((p) => p.kind === "colorblind").length).toBeGreaterThanOrEqual(3);
    expect(PALETTE_INFO.filter((p) => p.gradient).length).toBeGreaterThanOrEqual(2);
  });

  it("matches the published colors", () => {
    // d3-scale-chromatic schemeCategory10 / matplotlib tab10.
    expect(PALETTES.tableau10[0]).toEqual([0x1f, 0x77, 0xb4]);
    // d3-scale-chromatic schemeObservable10.
    expect(PALETTES.observable10[0]).toEqual([0x42, 0x69, 0xd0]);
    // Okabe–Ito orange, Tol bright blue, colorcet glasbey_light's third color.
    expect(PALETTES["okabe-ito"][0]).toEqual([0xe6, 0x9f, 0x00]);
    expect(PALETTES["tol-bright"][0]).toEqual([0x44, 0x77, 0xaa]);
    expect(PALETTES["glasbey-light"][2]).toEqual([0xb5, 0x00, 0xff]);
    expect(PALETTES["glasbey-dark"]).toHaveLength(256);
  });
});

describe("getPaletteColor", () => {
  it("repeats every palette from the start past its end", () => {
    for (const p of PALETTE_INFO) {
      const n = p.colors.length;
      expect(getPaletteColor(p.name, n)).toEqual(p.colors[0]);
      expect(getPaletteColor(p.name, 3 * n + 1)).toEqual(p.colors[1 % n]);
    }
  });

  it("never returns undefined, even for a negative or fractional index", () => {
    expect(getPaletteColor("standard", -1)).toEqual(PALETTES.standard[9]);
    expect(getPaletteColor("standard", 2.7)).toEqual(PALETTES.standard[2]);
  });

  it("falls back to Standard for a name this version doesn't know", () => {
    expect(getPaletteColor("from-the-future", 1)).toEqual(PALETTES.standard[1]);
    expect(getPaletteInfo("from-the-future").name).toBe("standard");
  });

  it("ignores a count for palettes that aren't gradients", () => {
    expect(getPaletteColor("tol-muted", 4, 5)).toEqual(PALETTES["tol-muted"][4]);
    expect(getPaletteColor("standard", 12, 13)).toEqual(PALETTES.standard[2]);
  });

  it("spreads a count of items over a gradient, first to last", () => {
    const stops = getPaletteInfo("turbo").gradient!.stops;
    expect(getPaletteColor("turbo", 0, 5)).toEqual(stops[0]);
    expect(getPaletteColor("turbo", 4, 5)).toEqual(stops[stops.length - 1]);
    // 3 of 5 is halfway: turbo's middle stop.
    expect(getPaletteColor("turbo", 2, 5)).toEqual(stops[8]);
    // A single item gets the middle.
    expect(getPaletteColor("viridis", 0, 1)).toEqual(sampleGradient(getPaletteInfo("viridis").gradient!.stops, 0.5));
    // 30 nodes still get 30 different colors.
    const thirty = Array.from({ length: 30 }, (_, i) => getPaletteColor("turbo", i, 30).join(","));
    expect(new Set(thirty).size).toBe(30);
  });

  it("stops a cyclic gradient a step short of its start", () => {
    // Rainbow's 12 stops, 12 items: exactly the stops, red first, never red again.
    for (let i = 0; i < 12; i++) expect(getPaletteColor("rainbow", i, 12)).toEqual(PALETTES.rainbow[i]);
    expect(getPaletteColor("rainbow", 5, 6)).toEqual([255, 0, 255]);
  });

  it("cycles a gradient's samples when no count is given (tracks, instances)", () => {
    expect(getPaletteColor("viridis", 10)).toEqual(PALETTES.viridis[0]);
  });
});

describe("sampleGradient", () => {
  const stops: RGB[] = [
    [0, 0, 0],
    [100, 200, 50],
  ];

  it("interpolates and clamps", () => {
    expect(sampleGradient(stops, 0)).toEqual([0, 0, 0]);
    expect(sampleGradient(stops, 0.5)).toEqual([50, 100, 25]);
    expect(sampleGradient(stops, 1)).toEqual([100, 200, 50]);
    expect(sampleGradient(stops, -1)).toEqual([0, 0, 0]);
    expect(sampleGradient(stops, 2)).toEqual([100, 200, 50]);
  });

  it("wraps a cyclic gradient back to its first stop", () => {
    expect(sampleGradient(stops, 0.75, true)).toEqual([50, 100, 25]);
    expect(sampleGradient(stops, 1, true)).toEqual([0, 0, 0]);
  });
});

describe("palette preference", () => {
  const def = DISPLAY_SETTINGS.find((d) => d.id === "display.palette")!;
  const options = def.control.kind === "select" && Array.isArray(def.control.options) ? def.control.options : [];

  it("offers every palette, grouped, with its colors and a note", () => {
    expect(options.map((o) => o.value)).toEqual(PALETTE_INFO.map((p) => p.name));
    for (const o of options) {
      expect(o.group).toBeDefined();
      expect(o.hint).toBeDefined();
      expect(o.swatches!.length).toBeGreaterThan(0);
    }
    expect(options.find((o) => o.value === "turbo")!.gradient).toBe(true);
    expect(options.find((o) => o.value === "okabe-ito")!.group).toBe("Colorblind-safe");
  });

  it("names the value by its label, and an unknown one as saved", () => {
    expect(formatValue(def, "standard")).toBe("Standard");
    expect(formatValue(def, "okabe-ito")).toBe("Okabe–Ito");
    expect(formatValue(def, "mystery")).toBe("mystery");
  });

  it("can be found by searching for colorblind palettes", async () => {
    const { matchesQuery } = await import("@/lib/settings/search");
    expect(matchesQuery(def, "colorblind")).toBe(true);
    expect(matchesQuery(def, "glasbey")).toBe(true);
  });
});
