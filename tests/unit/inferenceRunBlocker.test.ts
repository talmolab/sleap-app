import { describe, it, expect } from "../bun-test";
import { inferenceRunBlocker, type InferenceRunState } from "@/lib/inferenceRunBlocker";

const ok: InferenceRunState = {
  remoteEnabled: false,
  selectedWorkerId: null,
  workerConnected: false,
  remoteDataPath: "",
  sleapNnAvailable: true,
  predictOptionsProblem: null,
  multiSkeleton: false,
  trackOnly: false,
  modelCount: 1,
  modelsProblem: null,
  pipelineProblem: null,
  multiTargetProblem: null,
  customRangeInvalid: false,
  clipMissing: false,
};

describe("inferenceRunBlocker", () => {
  it("is null when a local run can start", () => {
    expect(inferenceRunBlocker(ok)).toBeNull();
  });

  it("needs sleap-nn locally", () => {
    expect(inferenceRunBlocker({ ...ok, sleapNnAvailable: false })).toContain("sleap-nn");
  });

  it("needs a connected worker and its data remotely, in that order", () => {
    const remote = { ...ok, remoteEnabled: true, sleapNnAvailable: false };
    expect(inferenceRunBlocker(remote)).toBe("Select a worker");
    expect(inferenceRunBlocker({ ...remote, selectedWorkerId: "w" })).toBe("Connect to the worker");
    expect(inferenceRunBlocker({ ...remote, selectedWorkerId: "w", workerConnected: true }))
      .toBe("Select the data on the worker");
    expect(inferenceRunBlocker({ ...remote, selectedWorkerId: "w", workerConnected: true, remoteDataPath: "/d.slp" }))
      .toBeNull();
  });

  it("shows a worker's version problem in full, and points at the local one", () => {
    const remote = { ...ok, remoteEnabled: true, selectedWorkerId: "w", workerConnected: true, remoteDataPath: "/d" };
    expect(inferenceRunBlocker({ ...remote, predictOptionsProblem: "Needs sleap-nn 0.4" })).toBe("Needs sleap-nn 0.4");
    expect(inferenceRunBlocker({ ...ok, predictOptionsProblem: "Needs sleap-nn 0.4" })).toContain("warning above");
  });

  it("needs a model, unless tracking only", () => {
    expect(inferenceRunBlocker({ ...ok, modelCount: 0 })).toBe("Add a model to run");
    expect(inferenceRunBlocker({ ...ok, modelCount: 0, trackOnly: true })).toBeNull();
    // Track only skips model and pipeline checks.
    expect(inferenceRunBlocker({ ...ok, trackOnly: true, pipelineProblem: "x", modelsProblem: "y" })).toBeNull();
  });

  it("points at the section with a model or pipeline problem", () => {
    expect(inferenceRunBlocker({ ...ok, modelsProblem: "wrong heads" })).toContain("Models");
    expect(inferenceRunBlocker({ ...ok, pipelineProblem: "too old" })).toContain("Model Type");
  });

  it("checks several skeletons' models and targets", () => {
    const multi = { ...ok, multiSkeleton: true, modelCount: 0 };
    expect(inferenceRunBlocker(multi)).toBeNull();
    expect(inferenceRunBlocker({ ...multi, modelsProblem: "x" })).toContain("Models");
    expect(inferenceRunBlocker({ ...multi, multiTargetProblem: "x" })).toContain("Data");
  });

  it("checks the frame range and clip", () => {
    expect(inferenceRunBlocker({ ...ok, customRangeInvalid: true })).toContain("range");
    expect(inferenceRunBlocker({ ...ok, clipMissing: true })).toContain("clip");
  });
});
