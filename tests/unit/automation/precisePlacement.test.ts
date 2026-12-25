// Why: an AI agent labels poses from scratch by looking at render_frame pictures. Precise placement needs the crop it
// asked for (not a padded square), brightness it can see into, a grid in frame pixels, and the option to give
// positions in the picture's own pixels; a wrong conversion or a silently changed crop moves every node.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { useProposalStore } from "@/stores/proposalStore";
import { useAiChangeStore } from "@/stores/aiChangeStore";
import { commandContext } from "@/commands/CommandContext";
import { registry } from "@/automation/tools";
import { enabledLevels } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { gridStep, labelDirections, MAX_EXACT_UPSCALE, pairDistances, planCrop } from "@/automation/coords";
import {
  autoLevels,
  clearRenders,
  clippedEqualizeLut,
  enhancePixels,
  equalizeLut,
  gammaLut,
  levelsLut,
  LOCAL_CLIP,
  localEqualize,
  luminanceHistogram,
  rememberRender,
  renderFrameRect,
  SHADOWS_GAMMA,
  skeletonPairs,
} from "@/automation/render";
import { loadFixtureWithOneInstance } from "../helpers/automationFixture";

let project: ReturnType<typeof loadFixtureWithOneInstance>;
const EDIT = { client: "Cursor", levels: enabledLevels({ edit: true }) };
const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content.find((c) => c.type === "text")!.text!);

async function code(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    return (e as AutomationError).code;
  }
  return null;
}

const frame = (f: number) => project.labels.find({ video: project.video, frameIdx: f })[0];
const ids = async (f: number) =>
  json(await registry.call("get_frame", { frame: f })).instances.map((i: { id: string }) => i.id) as string[];

/** A remembered picture of video 0 `frameIdx`: 3x of the frame from (100, 50), 300×240 pixels. */
const picture = (frameIdx: number, scale = 3) =>
  rememberRender({
    labels: project.labels,
    flagId: `frame:v0:f${frameIdx}`,
    videoIdx: 0,
    frameIdx,
    instIdx: null,
    transform: { originX: 100, originY: 50, scale, offsetX: 0, offsetY: 0 },
    width: 300,
    height: 240,
  });

beforeEach(async () => {
  useProposalStore.getState().clear();
  project = loadFixtureWithOneInstance();
  commandContext.reset();
  useAiChangeStore.getState().clear();
  clearRenders();
  await Promise.resolve();
});

describe("planCrop exact", () => {
  // Why: the old crop squared and padded the rectangle, so the animal landed in a corner of a picture it didn't ask for.
  it("shows exactly the rectangle asked for, enlarged by any factor up to 12x", () => {
    const c = planCrop({ bbox: [200, 100, 300, 150], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })!;
    expect([c.originX, c.originY, c.width, c.height]).toEqual([200, 100, 100, 50]);
    expect(c.scale).toBeCloseTo(10.92, 10);
    const tiny = planCrop({ bbox: [200, 100, 240, 120], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })!;
    expect(tiny.scale).toBe(MAX_EXACT_UPSCALE);
  });

  // Why: a rectangle hanging off the frame must not show pixels that aren't there; one entirely off it is a mistake.
  it("clamps to the frame, snaps outward to whole pixels, and refuses a rectangle with no area inside", () => {
    const c = planCrop({ bbox: [600.4, -20, 700, 30.2], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })!;
    expect([c.originX, c.originY, c.width, c.height]).toEqual([600, 0, 40, 31]);
    // Corners in either order.
    const r = planCrop({ bbox: [300, 150, 200, 100], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })!;
    expect([r.originX, r.originY, r.width, r.height]).toEqual([200, 100, 100, 50]);
    expect(planCrop({ bbox: [700, 10, 800, 50], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })).toBeNull();
    expect(planCrop({ bbox: [100, 100, 100, 150], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })).toBeNull();
  });

  // Why: a few-pixel rectangle at 12x would be a blur with no context; it grows about its centre, staying in the frame.
  it("grows a very small rectangle about its centre to 16 pixels, inside the frame", () => {
    const c = planCrop({ bbox: [100, 100, 104, 102], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })!;
    expect([c.originX, c.originY, c.width, c.height]).toEqual([94, 93, 16, 16]);
    const corner = planCrop({ bbox: [0, 0, 2, 2], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0, exact: true })!;
    expect([corner.originX, corner.originY, corner.width, corner.height]).toEqual([0, 0, 16, 16]);
  });

  // Why: render_flag, render_prediction and render_frame with an instance must keep producing the same pictures.
  it("leaves the default crop unchanged", () => {
    const opts = { bbox: [100, 100, 140, 120] as [number, number, number, number], frameW: 640, frameH: 480, maxEdge: 1092, pad: 0.5 };
    expect(planCrop(opts)).toEqual({ originX: 80, originY: 70, width: 80, height: 80, scale: 4 });
    expect(planCrop({ ...opts, bbox: [0, 0, 1900, 1000], frameW: 2000, frameH: 2000, maxEdge: 1000, pad: 0.1 })).toEqual({
      originX: 0,
      originY: 0,
      width: 2000,
      height: 2000,
      scale: 0.5,
    });
  });

  // Why: frame_rect tells the AI agent what the picture covers; it must match the transform it will convert with.
  it("reports the frame rectangle a render shows", () => {
    expect(renderFrameRect({ transform: { originX: 100, originY: 50, scale: 4, offsetX: 10, offsetY: 0 }, width: 400, height: 200 })).toEqual([
      110, 50, 210, 100,
    ]);
  });
});

describe("gridStep", () => {
  // Why: grid numbers must be round frame pixels, and enough lines to read a position without hiding the animal.
  it("picks a nice spacing with about 5 to 12 lines along the longer edge", () => {
    const nice = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
    for (const span of [16, 25, 40, 64, 100, 123, 160, 300, 480, 640, 1000, 1280, 1920, 4096, 10000]) {
      const step = gridStep(span);
      expect(nice).toContain(step);
      expect(span / step).toBeLessThanOrEqual(12);
      expect(span / step).toBeGreaterThanOrEqual(4.8);
    }
    expect(gridStep(100)).toBe(10);
    expect(gridStep(640)).toBe(100);
    expect(gridStep(300)).toBe(25);
    expect(gridStep(5)).toBe(1);
  });
});

describe("brightness lookup tables", () => {
  // Why: equalizing must spread a dark animal's few levels over the full range, keeping their order.
  it("equalize maps the darkest level present to black and the brightest to white, monotonically", () => {
    const hist = new Uint32Array(256);
    hist[10] = 50;
    hist[20] = 30;
    hist[40] = 20;
    const lut = equalizeLut(hist);
    expect(lut[10]).toBe(0);
    expect(lut[20]).toBe(Math.round((30 / 50) * 255));
    expect(lut[40]).toBe(255);
    for (let v = 1; v < 256; v++) expect(lut[v]).toBeGreaterThanOrEqual(lut[v - 1]);
  });

  // Why: a uniform region has nothing to spread; equalizing must not turn it white or black.
  it("equalize leaves a one-level or empty region as it is", () => {
    const one = new Uint32Array(256);
    one[77] = 9;
    expect(equalizeLut(one)[77]).toBe(77);
    expect(equalizeLut(new Uint32Array(256))[200]).toBe(200);
  });

  it("shadows lifts dark tones and keeps black and white", () => {
    const lut = gammaLut(SHADOWS_GAMMA);
    expect(lut[0]).toBe(0);
    expect(lut[255]).toBe(255);
    expect(lut[20]).toBe(Math.round(255 * Math.pow(20 / 255, 0.45)));
    expect(lut[20]).toBeGreaterThan(60);
  });

  // Why: the histogram is of brightness, so grey pixels count at their grey level whatever the channel weights.
  it("counts grey pixels at their level and remaps all three channels, not alpha", () => {
    const px = new Uint8ClampedArray([10, 10, 10, 255, 10, 10, 10, 255, 40, 40, 40, 128]);
    const hist = luminanceHistogram(px);
    expect(hist[10]).toBe(2);
    expect(hist[40]).toBe(1);
    enhancePixels(px, "equalize");
    expect([...px]).toEqual([0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 128]);
  });

  // Why: "local" exists because plain equalize turns the flat black of a mouse into speckle. The clip keeps a
  // flat region flat, while real detail a few levels apart inside a dark region still gets pulled apart.
  it("local leaves a flat region nearly as it was and spreads dark detail", () => {
    const flat = clippedEqualizeLut(Uint32Array.from({ length: 256 }, (_, v) => (v === 12 ? 4096 : 0)), LOCAL_CLIP);
    expect(Math.abs(flat[12] - 12)).toBeLessThanOrEqual(LOCAL_CLIP + 1);

    // An 8x8 picture: left half level 10, right half level 14, on an otherwise dark tile.
    const w = 8;
    const px = new Uint8ClampedArray(w * w * 4);
    for (let i = 0; i < w * w; i++) px.set([i % w < 4 ? 10 : 14, i % w < 4 ? 10 : 14, i % w < 4 ? 10 : 14, 200], i * 4);
    localEqualize(px, w, w, 1);
    expect(px[4 * 7] - px[0]).toBeGreaterThan(4);
    expect(px[1]).toBe(px[0]);
    expect(px[3]).toBe(200);
  });

  // Why: tables are blended between regions; a hard switch at region borders would draw seams across the animal.
  it("local blends between regions instead of switching at their borders", () => {
    const w = 64;
    const px = new Uint8ClampedArray(w * 4);
    // One row: a dark half and a bright half, each with a little noise.
    for (let x = 0; x < w; x++) px.set([x < 32 ? 10 + (x % 3) : 200 + (x % 3), 0, 0, 255], x * 4);
    const before = Array.from({ length: w }, (_, x) => px[x * 4]);
    localEqualize(px, w, 1, 4);
    const after = Array.from({ length: w }, (_, x) => px[x * 4]);
    // The same input level never jumps by more than a few levels between neighbours of the same phase.
    for (let x = 3; x < 32; x++) expect(Math.abs(after[x] - after[x - 3])).toBeLessThan(40);
    expect(Math.max(...after.slice(32)) - Math.max(...after.slice(0, 32))).toBeGreaterThan(50);
    expect(before[0]).toBe(10);
  });
});

describe("positions in a picture's pixels (render_id)", () => {
  // Why: picture → frame is origin + picture / scale at full precision; 3 rounded decimals put nodes off at 12x.
  it("add_instance converts with the render's exact transform", async () => {
    const r = picture(50, 1092 / 100);
    await registry.call("add_instance", { video: 0, frame: 50, nodes: { nose: [109.2, 54.6] }, render_id: r.renderId, reason: "x" }, EDIT);
    const [x, y] = frame(50).instances[0].points[0].xy;
    expect(x).toBeCloseTo(110, 10);
    expect(y).toBeCloseTo(55, 10);
  });

  it("set_nodes converts, and keeps null as not visible", async () => {
    const [id] = await ids(10);
    const r = picture(10);
    await registry.call("set_nodes", { instance: id, nodes: { nose: [30, 60], tail: null }, render_id: r.renderId, reason: "x" }, EDIT);
    const inst = frame(10).instances[0];
    expect(inst.points[0].xy).toEqual([110, 70]);
    expect(inst.points[2].visible).toBe(false);
  });

  it("batch converts each edit with its own render_id, and leaves others in frame pixels", async () => {
    const [a] = await ids(20);
    const r = picture(20);
    await registry.call(
      "batch",
      {
        edits: [
          { op: "set_nodes", instance: a, nodes: { nose: [3, 6] }, render_id: r.renderId },
          { op: "add_instance", video: 0, frame: 20, nodes: { head: [300, 240] }, render_id: r.renderId },
          { op: "add_instance", video: 0, frame: 20, nodes: { head: [7, 8] } },
        ],
        reason: "x",
      },
      EDIT,
    );
    const insts = frame(20).instances;
    expect(insts[0].points[0].xy).toEqual([101, 52]);
    expect(insts[2].points[1].xy).toEqual([200, 130]);
    expect(insts[3].points[1].xy).toEqual([7, 8]);
  });

  it("propose_instance stores frame pixels, so the proposal doesn't need the render later", async () => {
    const r = picture(50);
    const out = json(await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [30, 60] }, render_id: r.renderId, reason: "x" }, {}));
    clearRenders();
    await useAiChangeStore.getState().accept(out.proposal_id);
    expect(frame(50).instances[0].points[0].xy).toEqual([110, 70]);
  });

  // Why: another frame's picture has another transform (or another animal); positions outside it can't be real.
  it("refuses a render of another frame or video, positions outside the picture, and unknown renders", async () => {
    const [id] = await ids(10);
    const other = picture(20);
    const here = picture(10);
    expect(await code(() => registry.call("set_nodes", { instance: id, nodes: { nose: [5, 5] }, render_id: other.renderId, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("set_nodes", { instance: id, nodes: { nose: [301, 5] }, render_id: here.renderId, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("set_nodes", { instance: id, nodes: { nose: [-1, 5] }, render_id: here.renderId, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("add_instance", { video: 0, frame: 11, nodes: { nose: [5, 5] }, render_id: here.renderId, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("add_instance", { video: 0, frame: 10, nodes: { nose: [5, 5] }, render_id: "r999999", reason: "x" }, EDIT))).toBe("UNKNOWN_RENDER");
    expect(
      await code(() =>
        registry.call("batch", { edits: [{ op: "add_instance", video: 0, frame: 50, nodes: { nose: [5, 5] }, render_id: here.renderId }], reason: "x" }, EDIT),
      ),
    ).toBe("BAD_INPUT");
    expect(await code(() => registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [5, 5] }, render_id: here.renderId, reason: "x" }, {}))).toBe("BAD_INPUT");
    // render_id only goes with node edits.
    expect(await code(() => registry.call("batch", { edits: [{ op: "set_track", instance: id, track: "a", render_id: here.renderId }], reason: "x" }, EDIT))).toBe("BAD_INPUT");
    // Nothing changed.
    expect(frame(10).instances[0].points[0].xy).toEqual([100, 100]);
    expect(frame(11)).toBeUndefined();
    expect(frame(50)).toBeUndefined();
    expect(useAiChangeStore.getState().changes).toHaveLength(0);
  });
});

describe("render_frame points", () => {
  // Why: candidate markers are checked before any drawing, so a typo in a node name is reported, not drawn as nothing.
  // (The fixture video has no backend: getting past the checks shows up as RENDER_FAILED.)
  it("refuses unknown node names and another frame's render_id before reading the frame", async () => {
    const other = picture(20);
    const here = picture(10);
    const call = (args: Record<string, unknown>) => code(() => registry.call("render_frame", { video: 0, frame: 10, ...args }));
    expect(await call({ points: { snout: [1, 2] } })).toBe("BAD_INPUT");
    expect(await call({ points: { nose: [1, 2] }, render_id: other.renderId })).toBe("BAD_INPUT");
    expect(await call({ points: { nose: [400, 2] }, render_id: here.renderId })).toBe("BAD_INPUT");
    expect(await call({ render_id: here.renderId })).toBe("BAD_INPUT");
    expect(await call({ style: "outline" })).toBe("BAD_INPUT");
    expect(await call({ points: { nose: [1, 2] }, render_id: here.renderId, grid: true, enhance: "equalize", style: "precise" })).toBe("RENDER_FAILED");
  });
});

describe("levels window", () => {
  // Why: a black animal's detail sits in the darkest few dozen levels; the window must spread exactly those, in order.
  it("maps lo and below to black, hi and above to white, linear in between", () => {
    const lut = levelsLut(0, 70);
    expect(lut[0]).toBe(0);
    expect(lut[35]).toBe(Math.round(127.5));
    expect(lut[70]).toBe(255);
    expect(lut[200]).toBe(255);
    const mid = levelsLut(10, 20);
    expect([mid[0], mid[10], mid[11], mid[19], mid[20], mid[255]]).toEqual([0, 0, Math.round(25.5), Math.round(229.5), 255, 255]);
    for (let v = 1; v < 256; v++) expect(mid[v]).toBeGreaterThanOrEqual(mid[v - 1]);
  });

  // Why: fixed numbers fail when recordings differ in exposure; a picked window must follow the picture, give the
  // dark and the bright group each its whole range, and ignore a few specks.
  it("picks a window from the tones present: all of them, the darker group, or the brighter group", () => {
    const hist = new Uint32Array(256);
    for (let v = 20; v <= 50; v++) hist[v] = 400; // a dark animal
    for (let v = 150; v <= 200; v++) hist[v] = 600; // a lighter floor
    hist[0] = 3; // specks: under half a percent at each end
    hist[255] = 3;
    expect(autoLevels(hist, "auto")).toEqual([20, 200]);
    expect(autoLevels(hist, "dark")).toEqual([20, 50]);
    expect(autoLevels(hist, "bright")).toEqual([149, 200]);
    // The same scene two stops darker gets the same treatment, which fixed numbers would not give.
    const dim = new Uint32Array(256);
    for (let v = 5; v <= 12; v++) dim[v] = 400;
    for (let v = 38; v <= 50; v++) dim[v] = 600;
    expect(autoLevels(dim, "dark")).toEqual([5, 12]);
    expect(autoLevels(dim, "bright")).toEqual([37, 50]);
  });

  // Why: a window must always be usable (lo < hi); with nothing to spread, the picture is left as it is.
  it("leaves a one-tone or empty picture unchanged and never returns an empty window", () => {
    const flat = new Uint32Array(256);
    flat[90] = 1000;
    for (const mode of ["auto", "dark", "bright"] as const) {
      expect(autoLevels(flat, mode)).toEqual([0, 255]);
      expect(autoLevels(new Uint32Array(256), mode)).toEqual([0, 255]);
    }
    const two = new Uint32Array(256);
    two[90] = 500;
    two[91] = 500;
    for (const mode of ["auto", "dark", "bright"] as const) {
      const [lo, hi] = autoLevels(two, mode);
      expect(lo).toBeLessThan(hi);
    }
  });
});

describe("marker labels", () => {
  // Why: names beside each marker covered the pixels being judged; fanned outward they sit off the animal.
  it("points each name away from the centroid of the drawn points", () => {
    const d = labelDirections([
      [100, 100],
      [140, 100],
      [120, 80],
      [120, 120],
    ]);
    expect(d[0][0]).toBeCloseTo(-1, 10);
    expect(d[0][1]).toBeCloseTo(0, 10);
    expect(d[1][0]).toBeCloseTo(1, 10);
    expect(d[2][1]).toBeCloseTo(-1, 10);
    expect(d[3][1]).toBeCloseTo(1, 10);
    for (const [x, y] of d) expect(Math.hypot(x, y)).toBeCloseTo(1, 10);
  });

  // Why: with no "outward" (one point, or one on the centroid) the name still needs a fixed, predictable side.
  it("falls back to upper-right for a lone point, one at the centroid, and an unplaced one", () => {
    const ur = [Math.SQRT1_2, -Math.SQRT1_2];
    expect(labelDirections([[50, 60]])).toEqual([ur as [number, number]]);
    const d = labelDirections([
      [0, 0],
      [10, 0],
      [20, 0],
      [NaN, 5],
    ]);
    expect(d[1]).toEqual(ur as [number, number]);
    expect(d[3]).toEqual(ur as [number, number]);
    // The unplaced point doesn't pull the centroid.
    expect(d[0][0]).toBeCloseTo(-1, 10);
  });
});

describe("candidate distances", () => {
  // Why: agents checked ear spacing and neck-to-nose length by mental arithmetic; the numbers must match the points.
  it("measures skeleton edges and symmetry pairs whose nodes are both given, once each", () => {
    const pts = { nose: [0, 0], head: [3, 4], left_ear: [10, 10], right_ear: [13.03, 10], tail: [100, 0] } as const;
    const out = pairDistances(pts, [
      ["nose", "head"],
      ["head", "neck"],
      ["head", "nose"],
      ["left_ear", "right_ear"],
    ]);
    expect(out).toEqual({ "nose - head": 5, "left_ear - right_ear": 3 });
    expect(pairDistances(pts, [])).toEqual({});
  });

  it("takes the pairs from the skeleton: edges, then symmetries", () => {
    expect(skeletonPairs(project.labels.skeletons[0])).toEqual([
      ["nose", "head"],
      ["head", "tail"],
    ]);
    expect(
      skeletonPairs({ nodeNames: ["a", "b", "c"], edgeIndices: [[0, 1]], symmetryNames: [["b", "c"]] } as unknown as Parameters<typeof skeletonPairs>[0]),
    ).toEqual([
      ["a", "b"],
      ["b", "c"],
    ]);
  });
});

describe("render_frame crops and levels", () => {
  // Why: conflicting arguments must be refused up front, not silently resolved one way.
  // (The fixture video has no backend: getting past the checks shows up as RENDER_FAILED.)
  it("refuses crop with crops, crops with instance, levels with enhance, and malformed values", async () => {
    const [id] = await ids(10);
    const call = (args: Record<string, unknown>) => code(() => registry.call("render_frame", { video: 0, frame: 10, ...args }));
    const box = [10, 10, 60, 60];
    expect(await call({ crop: box, crops: [box] })).toBe("BAD_INPUT");
    expect(await call({ instance: id, crops: [box] })).toBe("BAD_INPUT");
    expect(await call({ crops: [] })).toBe("BAD_INPUT");
    expect(await call({ crops: [box, box, box, box, box] })).toBe("BAD_INPUT");
    expect(await call({ crops: [[1, 2, 3]] })).toBe("BAD_INPUT");
    expect(await call({ levels: [0, 70], enhance: "shadows" })).toBe("BAD_INPUT");
    expect(await call({ levels: [70, 70] })).toBe("BAD_INPUT");
    expect(await call({ levels: [80, 20] })).toBe("BAD_INPUT");
    expect(await call({ levels: [0, 256] })).toBe("BAD_INPUT");
    expect(await call({ levels: [0.5, 70] })).toBe("BAD_INPUT");
    expect(await call({ crops: [box], points: { snout: [1, 2] } })).toBe("BAD_INPUT");
    expect(await call({ crops: [box, [0, 0, 20, 20]], levels: [0, 70], points: { nose: [20, 20], head: [30, 30] }, grid: true, style: "precise" })).toBe(
      "RENDER_FAILED",
    );
    expect(await call({ levels: [0, 70] })).toBe("RENDER_FAILED");
    // A picked window is accepted wherever numbers are; other words and bare numbers are not.
    expect(await call({ levels: "dark" })).toBe("RENDER_FAILED");
    expect(await call({ crops: [{ rect: box, levels: "bright" }, box], levels: "auto" })).toBe("RENDER_FAILED");
    expect(await call({ levels: "darkest" })).toBe("BAD_INPUT");
    expect(await call({ levels: 70 })).toBe("BAD_INPUT");
    expect(await call({ levels: "dark", enhance: "local" })).toBe("BAD_INPUT");
  });
});
