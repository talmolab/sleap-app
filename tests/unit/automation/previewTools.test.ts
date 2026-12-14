// Why: render_frame previews candidate poses before anything is saved. Several candidate animals in one picture and a
// brightness setting per crop must be parsed exactly as asked: a candidate drawn from the wrong set, or a crop drawn
// with the wrong setting, would mislead the placement it exists to check. (Pure logic only; the drawing is checked by eye.)
import { describe, it, expect, beforeEach } from "../../bun-test";
import { registry } from "@/automation/tools";
import { AutomationError } from "@/automation/errors";
import {
  candidateDistances,
  candidatePoints,
  clearRenders,
  EDGE_TRIM,
  MAX_CANDIDATES,
  rememberRender,
  resolveCrops,
  skeletonPairs,
  trimSegment,
} from "@/automation/render";
import { loadFixtureWithOneInstance } from "../helpers/automationFixture";

let project: ReturnType<typeof loadFixtureWithOneInstance>;
const NAMES = ["nose", "head", "tail"];
const WHERE = { videoIdx: 0, frameIdx: 10 };

async function failure(fn: () => unknown): Promise<{ code: string; message: string } | null> {
  try {
    await fn();
  } catch (e) {
    return { code: (e as AutomationError).code, message: (e as Error).message };
  }
  return null;
}

/** A remembered 3x picture of video 0 frame 10 from (100, 50), 300×240 pixels. */
const picture = () =>
  rememberRender({
    labels: project.labels,
    flagId: "frame:v0:f10",
    videoIdx: 0,
    frameIdx: 10,
    instIdx: null,
    transform: { originX: 100, originY: 50, scale: 3, offsetX: 0, offsetY: 0 },
    width: 300,
    height: 240,
  });

beforeEach(() => {
  project = loadFixtureWithOneInstance();
  clearRenders();
});

describe("candidate animals", () => {
  // Why: the one-object form must keep working exactly as before; the array form is one set per animal, in order.
  it("parses one object as one candidate and an array as one candidate each", () => {
    const one = candidatePoints(NAMES, WHERE, { nose: [10, 20], head: [13, 24] }, undefined);
    expect(one.multi).toBe(false);
    expect(one.sets).toHaveLength(1);
    expect(one.sets[0].map((p) => [p.name, p.nodeIdx, p.x, p.y])).toEqual([
      ["nose", 0, 10, 20],
      ["head", 1, 13, 24],
    ]);
    const two = candidatePoints(NAMES, WHERE, [{ nose: [1, 2] }, { head: [3, 4], tail: [5, 6] }], undefined);
    expect(two.multi).toBe(true);
    expect(two.sets.map((s) => s.map((p) => p.name))).toEqual([["nose"], ["head", "tail"]]);
  });

  // Why: with several candidates, "no node X" is useless unless it says which candidate has the typo.
  it("names the candidate index in errors, and refuses more than six or a non-object", async () => {
    const bad = await failure(() => candidatePoints(NAMES, WHERE, [{ nose: [1, 2] }, { nose: [1, 2] }, { snout: [1, 2] }], undefined));
    expect(bad?.code).toBe("BAD_INPUT");
    expect(bad?.message).toContain('points[2]: no node "snout"');
    expect((await failure(() => candidatePoints(NAMES, WHERE, [{ nose: [1, 2] }, { head: [1] }], undefined)))?.message).toContain(
      'points[1]: "head" should be [x, y]',
    );
    expect((await failure(() => candidatePoints(NAMES, WHERE, { snout: [1, 2] }, undefined)))?.message).toContain('points: no node "snout"');
    const seven = Array.from({ length: MAX_CANDIDATES + 1 }, () => ({ nose: [1, 2] }));
    expect((await failure(() => candidatePoints(NAMES, WHERE, seven, undefined)))?.code).toBe("BAD_INPUT");
    expect((await failure(() => candidatePoints(NAMES, WHERE, [], undefined)))?.code).toBe("BAD_INPUT");
    expect((await failure(() => candidatePoints(NAMES, WHERE, [[1, 2]], undefined)))?.code).toBe("BAD_INPUT");
    // Through the tool too, before the frame is read (the fixture video can't be read: RENDER_FAILED means it got past the checks).
    const call = (args: Record<string, unknown>) => failure(() => registry.call("render_frame", { video: 0, frame: 10, ...args }));
    expect((await call({ points: [{ nose: [1, 2] }, { snout: [1, 2] }] }))?.message).toContain("points[1]");
    expect((await call({ points: seven }))?.code).toBe("BAD_INPUT");
    expect((await call({ points: [{ nose: [1, 2] }, { head: [3, 4] }], point_names: false, point_edges: false }))?.code).toBe("RENDER_FAILED");
  });

  // Why: with render_id every candidate is in that picture's pixels; converting only the first would misplace the rest.
  it("converts every candidate from render_id's picture pixels, and names the candidate outside it", async () => {
    const r = picture();
    const c = candidatePoints(NAMES, WHERE, [{ nose: [30, 60] }, { head: [3, 6] }], r.renderId);
    expect(c.sets[0][0]).toMatchObject({ x: 110, y: 70 });
    expect(c.sets[1][0]).toMatchObject({ x: 101, y: 52 });
    expect((await failure(() => candidatePoints(NAMES, WHERE, [{ nose: [1, 1] }, { head: [400, 6] }], r.renderId)))?.message).toContain("points[1]");
  });

  // Why: callers read distances per candidate; the one-object form must keep returning one object.
  it("returns one distances object for one object, and an array in candidate order for an array", () => {
    const pairs = skeletonPairs(project.labels.skeletons[0]);
    const one = candidatePoints(NAMES, WHERE, { nose: [0, 0], head: [3, 4] }, undefined);
    expect(candidateDistances(one, pairs)).toEqual({ "nose - head": 5 });
    const many = candidatePoints(NAMES, WHERE, [{ nose: [0, 0], head: [3, 4] }, { head: [0, 0], tail: [0, 10] }, { tail: [1, 1] }], undefined);
    expect(candidateDistances(many, pairs)).toEqual([{ "nose - head": 5 }, { "head - tail": 10 }, {}]);
  });

  // Why: an edge line must leave each reticle and its clear centre untouched; one too short to show is skipped.
  it("trims edge lines clear of both reticles and drops ones too short", () => {
    const s = trimSegment(0, 0, 100, 0)!;
    expect(s).toEqual([EDGE_TRIM, 0, 100 - EDGE_TRIM, 0]);
    const d = trimSegment(0, 0, 30, 40, 10)!;
    expect(d.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([6, 8, 24, 32]);
    expect(trimSegment(0, 0, 2 * EDGE_TRIM, 0)).toBeNull();
    expect(trimSegment(5, 5, 5, 5)).toBeNull();
  });
});

describe("crops with their own brightness", () => {
  const box: [number, number, number, number] = [10, 10, 60, 60];

  // Why: a plain and a stretched picture of one rectangle side by side is the point; each must get its own setting.
  it("takes the call's setting for plain rectangles and an item's own setting instead, even the same rect twice", () => {
    expect(resolveCrops([box], { levels: [0, 70] })).toEqual([{ rect: box, enhance: undefined, levels: [0, 70] }]);
    expect(
      resolveCrops([{ rect: box, enhance: "local" }, { rect: box }, { rect: box, levels: [0, 50] }, { rect: box, enhance: "none" }], { enhance: "shadows" }),
    ).toEqual([
      { rect: box, enhance: "local" },
      { rect: box, enhance: "shadows", levels: undefined },
      { rect: box, levels: [0, 50] },
      { rect: box },
    ]);
    // "none" is plain even when the call sets levels.
    expect(resolveCrops([{ rect: box, enhance: "none" }], { levels: [0, 70] })).toEqual([{ rect: box }]);
    // A picked window is a setting like any other: per item, or inherited from the call.
    expect(resolveCrops([{ rect: box, levels: "dark" }, box], { levels: "auto" })).toEqual([
      { rect: box, levels: "dark" },
      { rect: box, enhance: undefined, levels: "auto" },
    ]);
  });

  // Why: conflicting or malformed settings on one item must be refused, naming the item, not resolved silently.
  it("refuses levels with an enhance on one item, bad levels, unknown modes and malformed items", async () => {
    const bad = async (crops: unknown, call = {}) => failure(() => resolveCrops(crops, call));
    expect((await bad([box, { rect: box, levels: [0, 50], enhance: "local" }]))?.message).toContain("crops[1]: levels and enhance");
    expect((await bad([{ rect: box, levels: [50, 50] }]))?.message).toContain("crops[0].levels");
    expect((await bad([{ rect: box, levels: "darkest" }]))?.message).toContain("crops[0].levels");
    expect((await bad([{ rect: box, enhance: "sharpen" }]))?.code).toBe("BAD_INPUT");
    expect((await bad([{ rect: [1, 2, 3] }]))?.message).toContain("crops[0]");
    expect((await bad([{ levels: [0, 50] }]))?.code).toBe("BAD_INPUT");
    expect((await bad([]))?.code).toBe("BAD_INPUT");
    expect((await bad([box, box, box, box, box]))?.code).toBe("BAD_INPUT");
    const call = (args: Record<string, unknown>) => failure(() => registry.call("render_frame", { video: 0, frame: 10, ...args }));
    expect((await call({ crops: [{ rect: box, levels: [0, 50], enhance: "local" }] }))?.code).toBe("BAD_INPUT");
    expect((await call({ crops: [{ rect: box, extra: 1 }] }))?.code).toBe("BAD_INPUT");
    expect((await call({ crops: [box], levels: [0, 70], enhance: "local" }))?.code).toBe("BAD_INPUT");
    expect((await call({ crops: [{ rect: box, enhance: "local" }, box, { rect: box, levels: [0, 50] }], enhance: "local" }))?.code).toBe("RENDER_FAILED");
  });
});
