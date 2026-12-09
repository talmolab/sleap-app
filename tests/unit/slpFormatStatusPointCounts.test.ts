/**
 * `countUnlabeledAndOccluded` reads sleap-io.js's point columns instead of the
 * per-point `points` views (which made the StatusBar's format scan take seconds
 * per edit on large projects). It must count exactly what the `points` path
 * does, and the fast path must actually be taken on real instances.
 */

import { describe, it, expect } from "../bun-test";
import { Instance, PredictedInstance, Skeleton } from "@talmolab/sleap-io.js";
import {
  countUnlabeledAndOccluded,
  isOccludedPoint,
  pointColumnsOf,
} from "@/lib/slpFormatStatus";
import { isUnlabeledPoint } from "@/lib/slpFormat";
import { applyPointState, type PointState } from "@/lib/pointState";

const skeleton = new Skeleton({ nodes: ["a", "b", "c", "d", "e", "f"], name: "s" });

/** Points: visible, occluded, unlabeled, absent (hidden, no coords), visible, occluded. */
const STATES: PointState[] = ["visible", "occluded", "unlabeled", "absent", "visible", "occluded"];

function withStates<T extends Instance>(inst: T): T {
  inst.points.forEach((p, i) => {
    p.xy = [10 + i, 20 + i];
    applyPointState(p, STATES[i]);
  });
  return inst;
}

/** The same counts through the `points` views. */
function countViaPoints(inst: Instance) {
  let unlabeled = 0;
  let occluded = 0;
  for (const p of inst.points) {
    if (isUnlabeledPoint(p)) unlabeled += 1;
    else if (isOccludedPoint(p)) occluded += 1;
  }
  return { unlabeled, occluded };
}

describe("countUnlabeledAndOccluded", () => {
  it("matches the points path on a user instance, via the columns", () => {
    const inst = withStates(new Instance({ skeleton, points: {} }));
    expect(pointColumnsOf(inst)).not.toBeNull();
    expect(countUnlabeledAndOccluded(inst)).toEqual(countViaPoints(inst));
    expect(countUnlabeledAndOccluded(inst)).toEqual({ unlabeled: 1, occluded: 2 });
  });

  it("matches the points path on a predicted instance", () => {
    const inst = withStates(new PredictedInstance({ skeleton, points: {}, score: 0.9 }));
    expect(pointColumnsOf(inst)).not.toBeNull();
    expect(countUnlabeledAndOccluded(inst)).toEqual(countViaPoints(inst));
  });

  it("counts nothing for an instance with every point visible", () => {
    const inst = new Instance({ skeleton, points: {} });
    inst.points.forEach((p, i) => {
      p.xy = [i, i];
      p.visible = true;
    });
    expect(countUnlabeledAndOccluded(inst)).toEqual({ unlabeled: 0, occluded: 0 });
  });

  it("falls back to points for an object without columns", () => {
    const standIn = {
      points: [
        { xy: [1, 2], visible: false, labeled: true },
        { xy: [NaN, NaN], visible: false, labeled: false },
        { xy: [3, 4], visible: true },
      ],
    } as unknown as Instance;
    expect(pointColumnsOf(standIn)).toBeNull();
    expect(countUnlabeledAndOccluded(standIn)).toEqual({ unlabeled: 1, occluded: 1 });
  });
});
