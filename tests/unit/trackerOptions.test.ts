/**
 * The tracker options beyond the classic tracker's original set: the MOT
 * trackers (`--tracker`), their options, identity linking and the classic
 * candidate / OKS / appearance options — the argv they produce, what sleap-nn
 * would refuse, the version gate, the remembered settings and the Connect
 * worker notice.
 */
import { describe, it, expect } from "../bun-test";
import type { InferenceConfig } from "@/stores/inferenceStore";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import { buildInferenceArgs } from "@/platform/inferenceArgs";
import {
  localTrackerOptionsProblem,
  MOT_TRACKER_INFO,
  MOT_TRACKERS,
  TRACKER_OPTION_DEFAULTS,
  TRACKER_OPTION_KEYS,
  trackingSettingsProblem,
  type MotTrackerName,
} from "@/lib/trackerOptions";
import { sanitizeSavedInferenceSettings, settingsToSave } from "@/lib/inferenceSettings";
import {
  configForSkeletonRun,
  localTrackingRunProblem,
  resolveSkeletonInferenceSettings,
} from "@/lib/multiSkeletonInference";
import { remoteIgnoredSettings } from "@/lib/remoteInferenceSupport";

function config(over: Partial<InferenceConfig> = {}): InferenceConfig {
  return { ...INFERENCE_DEFAULTS, modelPaths: ["/m/centroid", "/m/ci"], videoIndex: 0, frameRange: "video", ...over };
}

const io = { dataPath: "in.slp", outputPath: "out.slp" };
const args = (over: Partial<InferenceConfig> = {}) => buildInferenceArgs(config(over), io);

/** The argv from `--tracking` up to (not including) the next non-tracking section. */
function trackingSlice(argv: string[]): string[] {
  const i = argv.indexOf("--tracking");
  return i < 0 ? [] : argv.slice(i);
}

/** Every classic-tracker flag sleap-nn refuses with a MOT `--tracker` (`CLASSIC_ONLY_OPTIONS` + candidates). */
const CLASSIC_ONLY_FLAGS = [
  "--candidates_method",
  "--tracking_window_size",
  "--min_new_track_points",
  "--min_match_points",
  "--scoring_reduction",
  "--robust_best_instance",
  "--appearance_weight",
  "--euclidean_scale",
  "--track_matching_method",
  "--use_flow",
  "--of_img_scale",
  "--of_window_size",
  "--of_max_levels",
  "--use_kalman",
  "--kf_track_features",
  "--kf_init_frame_count",
  "--kf_node_indices",
  "--kf_reset_gap_size",
  "--tracking_target_instance_count",
  "--tracking_pre_cull_to_target",
  "--tracking_pre_cull_iou_threshold",
  "--tracking_clean_instance_count",
  "--tracking_clean_iou_threshold",
  "--post_connect_single_breaks",
];

const MOT_ONLY_FLAGS = [
  "--tracker",
  "--track_buffer",
  "--min_hits",
  "--track_high_threshold",
  "--track_low_threshold",
  "--new_track_threshold",
  "--min_match_similarity",
  "--appearance_threshold",
];

/** Every flag that changes the classic tracker's behavior: everything that differs from it. */
const ALL_CLASSIC_OVERRIDES: Partial<InferenceConfig> = {
  matchingMethod: "greedy",
  trackingWindowSize: 9,
  robust: 0.9,
  connectSingleBreaks: true,
  minMatchPoints: 2,
  minNewTrackPoints: 3,
  scoringReduction: "max",
  trackingTargetInstanceCount: 2,
  trackingPreCullToTarget: true,
  trackingCleanInstanceCount: 2,
  candidatesMethod: "local_queues",
  appearanceWeight: 0.3,
  euclideanScale: 12,
  kfNodeIndices: [0, 1],
};

describe("defaults are unchanged", () => {
  it("a default run (no tracking) sends no tracking flag", () => {
    expect(args()).not.toContain("--tracking");
  });

  it("default classic tracking sends exactly what it always did", () => {
    // origin/main's argv for the default config with tracking on.
    expect(trackingSlice(args({ tracking: true }))).toEqual([
      "--tracking",
      "--track_matching_method", "hungarian",
      "--tracking_window_size", "5",
      "--robust_best_instance", "0.95",
      "--min_match_points", "0",
      "--min_new_track_points", "0",
      "--scoring_reduction", "mean",
    ]);
  });

  it("the new options default to unset / off", () => {
    for (const k of TRACKER_OPTION_KEYS) expect(INFERENCE_DEFAULTS[k]).toEqual(TRACKER_OPTION_DEFAULTS[k]);
  });

  it("a config saved before the new options existed builds the same argv as the defaults", () => {
    const old = config({ tracking: true }) as Partial<InferenceConfig>;
    for (const k of TRACKER_OPTION_KEYS) delete old[k];
    expect(buildInferenceArgs(old as InferenceConfig, io)).toEqual(args({ tracking: true }));
    const oldMot = { ...old, trackerMethod: "bytetrack" } as InferenceConfig;
    expect(trackingSlice(buildInferenceArgs(oldMot, io))).toEqual(["--tracking", "--tracker", "bytetrack"]);
  });
});

describe("MOT trackers", () => {
  it.each(MOT_TRACKERS.map((t) => [t]))("%s: sends --tracker and no classic-tracker flag", (tracker) => {
    const argv = args({ tracking: true, trackerMethod: tracker as MotTrackerName, ...ALL_CLASSIC_OVERRIDES });
    expect(trackingSlice(argv)).toEqual(["--tracking", "--tracker", tracker]);
    for (const flag of CLASSIC_ONLY_FLAGS) expect(argv).not.toContain(flag);
  });

  it("a flow or Kalman setting left from the classic tracker is not sent", () => {
    for (const leftover of ["flow", "kalman"] as const) {
      const classic = args({ tracking: true, trackerMethod: leftover });
      expect(classic).toContain(leftover === "flow" ? "--use_flow" : "--use_kalman");
    }
    const argv = args({ tracking: true, trackerMethod: "ocsort", flowImgScale: 0.5, kfInitFrameCount: 3 });
    expect(argv).not.toContain("--use_flow");
    expect(argv).not.toContain("--use_kalman");
  });

  it("sends each MOT option that is set, and none that is unset (preset)", () => {
    const argv = args({
      tracking: true,
      trackerMethod: "bytetrack",
      trackBuffer: 60,
      minHits: 1,
      trackHighThreshold: 0.4,
      trackLowThreshold: 0.05,
      newTrackThreshold: 0.5,
      minMatchSimilarity: 0.25,
    });
    expect(trackingSlice(argv)).toEqual([
      "--tracking",
      "--tracker", "bytetrack",
      "--track_buffer", "60",
      "--min_hits", "1",
      "--track_high_threshold", "0.4",
      "--track_low_threshold", "0.05",
      "--new_track_threshold", "0.5",
      "--min_match_similarity", "0.25",
    ]);
    // A zero is a value, not "unset".
    expect(trackingSlice(args({ tracking: true, trackerMethod: "sort", trackBuffer: 0 }))).toEqual([
      "--tracking", "--tracker", "sort", "--track_buffer", "0",
    ]);
  });

  it("sends --appearance_threshold only for the appearance trackers", () => {
    for (const tracker of MOT_TRACKERS) {
      const num = args({ tracking: true, trackerMethod: tracker, appearanceThreshold: 0.6 });
      const auto = args({ tracking: true, trackerMethod: tracker, appearanceThreshold: "auto" });
      if (MOT_TRACKER_INFO[tracker].appearance) {
        expect(num[num.indexOf("--appearance_threshold") + 1]).toBe("0.6");
        expect(auto[auto.indexOf("--appearance_threshold") + 1]).toBe("auto");
      } else {
        expect(num).not.toContain("--appearance_threshold");
        expect(auto).not.toContain("--appearance_threshold");
      }
    }
    expect(MOT_TRACKERS.filter((t) => MOT_TRACKER_INFO[t].appearance)).toEqual([
      "deepsort", "strongsort", "botsort", "deepocsort",
    ]);
  });

  it("maps the similarity to --scoring_method, and leaves it to the preset by default", () => {
    const sim = (motSimilarity: InferenceConfig["motSimilarity"]) =>
      args({ tracking: true, trackerMethod: "sort", motSimilarity });
    expect(sim("auto")).not.toContain("--scoring_method");
    expect(sim("oks")).toContain("oks");
    expect(sim("iou")[sim("iou").indexOf("--scoring_method") + 1]).toBe("iou");
    expect(sim("centroid")[sim("centroid").indexOf("--scoring_method") + 1]).toBe("euclidean_dist");
    // MOT never sends a classic --features (bboxes / centroids are refused).
    expect(sim("iou")).not.toContain("--features");
    expect(sim("centroid")).not.toContain("--features");
  });

  it("ignores the classic similarity (its --features would be refused)", () => {
    const argv = args({ tracking: true, trackerMethod: "sort", similarityMethod: "centroids" });
    expect(argv).not.toContain("--features");
    expect(argv).not.toContain("--scoring_method");
  });

  it("sends --oks_stddev only with OKS similarity", () => {
    const withOks = args({ tracking: true, trackerMethod: "sort", motSimilarity: "oks", oksStddev: 0.05 });
    expect(withOks[withOks.indexOf("--oks_stddev") + 1]).toBe("0.05");
    expect(args({ tracking: true, trackerMethod: "sort", oksStddev: 0.05 })).not.toContain("--oks_stddev");
    expect(args({ tracking: true, trackerMethod: "sort", motSimilarity: "iou", oksStddev: 0.05 })).not.toContain("--oks_stddev");
  });

  it("sends Max tracks as the known animal count", () => {
    const argv = args({ tracking: true, trackerMethod: "bytetrack", maxTracks: 2 });
    expect(trackingSlice(argv)).toEqual(["--tracking", "--tracker", "bytetrack", "--max_tracks", "2"]);
  });

  it("works for a track-only (retrack) run: no model, predict --tracking --tracker", () => {
    const argv = buildInferenceArgs(
      config({ trackOnly: true, tracking: true, modelPaths: [], trackerMethod: "bytetrack", linkTracklets: true }),
      io,
    );
    expect(argv[0]).toBe("predict");
    expect(argv).not.toContain("--model_paths");
    expect(trackingSlice(argv)).toEqual(["--tracking", "--tracker", "bytetrack", "--link_tracklets"]);
  });

  it("isn't sent where the run can't track (a box detector alone)", () => {
    const argv = args({ pipeline: "bbox", tracking: true, trackerMethod: "bytetrack", linkTracklets: true });
    for (const flag of ["--tracking", ...MOT_ONLY_FLAGS, "--link_tracklets"]) expect(argv).not.toContain(flag);
  });
});

describe("identity linking", () => {
  it("sends --link_tracklets after either tracker family", () => {
    expect(trackingSlice(args({ tracking: true, linkTracklets: true })).at(-1)).toBe("--link_tracklets");
    expect(trackingSlice(args({ tracking: true, trackerMethod: "ocsort", linkTracklets: true }))).toEqual([
      "--tracking", "--tracker", "ocsort", "--link_tracklets",
    ]);
    expect(args({ tracking: true, trackerMethod: "kalman", linkTracklets: true })).toContain("--link_tracklets");
  });

  it("is off by default", () => {
    expect(args({ tracking: true })).not.toContain("--link_tracklets");
    expect(args({ tracking: true, trackerMethod: "sort" })).not.toContain("--link_tracklets");
  });
});

describe("classic tracker additions", () => {
  it("sends --candidates_method only when not Auto", () => {
    expect(args({ tracking: true })).not.toContain("--candidates_method");
    const argv = args({ tracking: true, candidatesMethod: "local_queues" });
    expect(argv[argv.indexOf("--candidates_method") + 1]).toBe("local_queues");
    const fw = args({ tracking: true, candidatesMethod: "fixed_window" });
    expect(fw[fw.indexOf("--candidates_method") + 1]).toBe("fixed_window");
  });

  it("sends --oks_stddev only with OKS similarity", () => {
    const argv = args({ tracking: true, oksStddev: 0.05 });
    expect(argv[argv.indexOf("--oks_stddev") + 1]).toBe("0.05");
    expect(args({ tracking: true, similarityMethod: "iou", oksStddev: 0.05 })).not.toContain("--oks_stddev");
  });

  it("sends the appearance blend only for Simple, with the scale when set", () => {
    const argv = args({ tracking: true, appearanceWeight: 0.3, euclideanScale: 12, similarityMethod: "centroids" });
    expect(argv[argv.indexOf("--appearance_weight") + 1]).toBe("0.3");
    expect(argv[argv.indexOf("--euclidean_scale") + 1]).toBe("12");
    const noScale = args({ tracking: true, appearanceWeight: 0.3 });
    expect(noScale).not.toContain("--euclidean_scale");
    // sleap-nn refuses the blend with a motion model.
    expect(args({ tracking: true, trackerMethod: "flow", appearanceWeight: 0.3 })).not.toContain("--appearance_weight");
    expect(args({ tracking: true, trackerMethod: "kalman", appearanceWeight: 0.3 })).not.toContain("--appearance_weight");
    // A scale without a weight is inert: not sent.
    expect(args({ tracking: true, euclideanScale: 12 })).not.toContain("--euclidean_scale");
  });

  it("never sends a MOT-only option for the classic tracker", () => {
    const argv = args({
      tracking: true,
      trackBuffer: 60,
      minHits: 1,
      trackHighThreshold: 0.4,
      trackLowThreshold: 0.05,
      newTrackThreshold: 0.5,
      minMatchSimilarity: 0.25,
      appearanceThreshold: 0.5,
      motSimilarity: "iou",
    });
    for (const flag of MOT_ONLY_FLAGS) expect(argv).not.toContain(flag);
  });
});

describe("version gate (local sleap-nn)", () => {
  const mot = config({ tracking: true, trackerMethod: "bytetrack" });
  it("blocks a MOT tracker or identity linking before sleap-nn 0.3.5", () => {
    expect(localTrackerOptionsProblem([mot], "0.3.4")).toContain("ByteTrack tracker requires sleap-nn >= 0.3.5");
    expect(localTrackerOptionsProblem([config({ tracking: true, linkTracklets: true })], "0.3.2")).toContain(
      "Identity linking requires sleap-nn >= 0.3.5",
    );
    expect(localTrackerOptionsProblem([mot], "0.3.5")).toBeNull();
    expect(localTrackerOptionsProblem([mot], "0.4.0a0")).toBeNull();
  });

  it("blocks the appearance blend before sleap-nn 0.3.4", () => {
    const blend = config({ tracking: true, appearanceWeight: 0.2 });
    expect(localTrackerOptionsProblem([blend], "0.3.3")).toContain("Appearance weight requires sleap-nn >= 0.3.4");
    expect(localTrackerOptionsProblem([blend], "0.3.4")).toBeNull();
  });

  it("names the newest version needed across options and runs", () => {
    const got = localTrackerOptionsProblem(
      [config({ tracking: true, appearanceWeight: 0.2 }), mot],
      "0.3.3",
    );
    expect(got).toContain("Appearance weight, ByteTrack tracker require sleap-nn >= 0.3.5 (installed: 0.3.3)");
  });

  it("doesn't block defaults, an unknown version, or a run that doesn't track", () => {
    expect(localTrackerOptionsProblem([config({ tracking: true })], "0.3.2")).toBeNull();
    expect(localTrackerOptionsProblem([mot], null)).toBeNull();
    expect(localTrackerOptionsProblem([mot], "not-a-version")).toBeNull();
    expect(localTrackerOptionsProblem([config({ trackerMethod: "bytetrack" })], "0.3.2")).toBeNull();
  });

  it("the legacy `track` fallback (< 0.3.2) is always blocked first", () => {
    // pickInferenceSubcommand uses `track` only below 0.3.2, where every new option is blocked.
    expect(localTrackerOptionsProblem([mot], "0.3.1")).not.toBeNull();
    expect(localTrackerOptionsProblem([config({ tracking: true, linkTracklets: true })], "0.3.1")).not.toBeNull();
  });
});

describe("tracking settings sleap-nn would refuse", () => {
  it("appearance needs re-ID vectors: only Track only can use it", () => {
    expect(trackingSettingsProblem(config({ tracking: true, trackerMethod: "deepsort" }))).toContain(
      "DeepSORT tracker needs re-ID vectors",
    );
    expect(trackingSettingsProblem(config({ tracking: true, appearanceWeight: 0.3 }))).toContain(
      "Appearance weight needs re-ID vectors",
    );
    expect(
      trackingSettingsProblem(config({ trackOnly: true, tracking: true, modelPaths: [], trackerMethod: "deepsort" })),
    ).toBeNull();
    expect(trackingSettingsProblem(config({ tracking: true, trackerMethod: "bytetrack" }))).toBeNull();
  });

  it("the appearance blend on a distance score needs a Euclidean scale", () => {
    const blend = (over: Partial<InferenceConfig>) =>
      trackingSettingsProblem(config({ trackOnly: true, tracking: true, modelPaths: [], appearanceWeight: 0.3, ...over }));
    expect(blend({ similarityMethod: "centroids" })).toContain("Euclidean scale");
    expect(blend({ similarityMethod: "euclidean_dist", euclideanScale: 10 })).toBeNull();
    expect(blend({ similarityMethod: "oks" })).toBeNull();
    expect(
      trackingSettingsProblem(config({ trackOnly: true, tracking: true, modelPaths: [], appearanceWeight: 0.3 }), 1),
    ).toContain("Euclidean scale");
  });

  it("low score threshold above high (resolved against the preset)", () => {
    // ByteTrack's preset high is 0.5.
    expect(trackingSettingsProblem(config({ tracking: true, trackerMethod: "bytetrack", trackLowThreshold: 0.6 }))).toContain(
      "Low score threshold (0.6) must not be above the high score threshold (0.5)",
    );
    expect(
      trackingSettingsProblem(config({ tracking: true, trackerMethod: "bytetrack", trackLowThreshold: 0.6, trackHighThreshold: 0.7 })),
    ).toBeNull();
  });

  it("is checked per skeleton run, with each run's own settings", () => {
    const cfg = config({
      skeletonRuns: [
        { skeletonName: "mouse", skeletonIndex: 0, modelPaths: ["/m"], pipeline: "top-down", nodeCount: 5,
          settings: { ...resolveSkeletonInferenceSettings({}), tracking: true, trackerMethod: "bytetrack" } },
        { skeletonName: "pellet", skeletonIndex: 1, modelPaths: ["/p"], pipeline: "top-down", nodeCount: 1,
          settings: { ...resolveSkeletonInferenceSettings({}), tracking: false } },
      ],
    });
    expect(localTrackingRunProblem(cfg, "0.3.4")).toContain("ByteTrack tracker requires sleap-nn >= 0.3.5");
    expect(localTrackingRunProblem(cfg, "0.4.0a4")).toBeNull();
  });
});

describe("remembered settings", () => {
  it("settings saved before the MOT trackers still load", () => {
    for (const m of ["simple", "flow", "kalman"]) {
      expect(sanitizeSavedInferenceSettings({ trackerMethod: m }).trackerMethod).toBe(m as InferenceConfig["trackerMethod"]);
    }
  });

  it("keeps a MOT tracker and the new options, and drops values that don't fit", () => {
    const saved = sanitizeSavedInferenceSettings({
      trackerMethod: "bytetrack",
      motSimilarity: "centroid",
      trackBuffer: 60,
      minHits: null,
      appearanceThreshold: "auto",
      linkTracklets: true,
      candidatesMethod: "local_queues",
      oksStddev: 0.05,
      appearanceWeight: 0.2,
      euclideanScale: null,
    });
    expect(saved).toEqual({
      trackerMethod: "bytetrack",
      motSimilarity: "centroid",
      trackBuffer: 60,
      minHits: null,
      appearanceThreshold: "auto",
      linkTracklets: true,
      candidatesMethod: "local_queues",
      oksStddev: 0.05,
      appearanceWeight: 0.2,
      euclideanScale: null,
    });
    const bad = sanitizeSavedInferenceSettings({
      trackerMethod: "legacy",
      motSimilarity: "bboxes",
      candidatesMethod: "nope",
      appearanceThreshold: 2,
      trackBuffer: "30",
    });
    expect(bad).toEqual({});
    expect(sanitizeSavedInferenceSettings({ appearanceThreshold: -0.5 }).appearanceThreshold).toBe(-0.5);
  });

  it("round-trips through what the panel saves", () => {
    const cfg = config({ tracking: true, trackerMethod: "deepocsort", appearanceThreshold: 0.4, trackBuffer: 10 });
    const saved = settingsToSave(cfg, { target: "video", customStart: "0", customEnd: "1" });
    const back = sanitizeSavedInferenceSettings(JSON.parse(JSON.stringify(saved)));
    for (const k of TRACKER_OPTION_KEYS) expect(back[k]).toEqual(cfg[k]);
    expect(back.trackerMethod).toBe("deepocsort");
  });

  it("per skeleton: keeps a MOT tracker, falls back on bad values", () => {
    const s = resolveSkeletonInferenceSettings({
      trackerMethod: "ocsort",
      trackBuffer: 12,
      appearanceThreshold: "auto",
      motSimilarity: "nope",
    });
    expect(s.trackerMethod).toBe("ocsort");
    expect(s.trackBuffer).toBe(12);
    expect(s.appearanceThreshold).toBe("auto");
    expect(s.motSimilarity).toBe("auto");
    expect(resolveSkeletonInferenceSettings({ trackerMethod: "kalman" }).trackerMethod).toBe("kalman");
    expect(resolveSkeletonInferenceSettings({ trackerMethod: "legacy" }).trackerMethod).toBe("simple");
  });

  it("a 1-node skeleton's MOT run uses the preset similarity, not OKS / IoU", () => {
    const run = configForSkeletonRun(config({ tracking: true }), {
      skeletonName: "pellet", skeletonIndex: 1, modelPaths: ["/p"], pipeline: "top-down", nodeCount: 1,
      settings: { ...resolveSkeletonInferenceSettings({}), tracking: true, trackerMethod: "sort", motSimilarity: "oks" },
    });
    expect(run.motSimilarity).toBe("auto");
    expect(buildInferenceArgs(run, io)).not.toContain("--scoring_method");
  });
});

describe("Connect worker notice", () => {
  it("lists nothing new at the defaults", () => {
    expect(remoteIgnoredSettings(config({ tracking: true }))).toEqual([]);
  });

  it("says a MOT tracker and the new options aren't applied", () => {
    expect(remoteIgnoredSettings(config({ tracking: true, trackerMethod: "bytetrack", linkTracklets: true }))).toEqual([
      "ByteTrack tracker and its settings (the worker runs the classic tracker)",
      "Identity linking",
    ]);
    expect(
      remoteIgnoredSettings(config({ tracking: true, candidatesMethod: "local_queues", oksStddev: 0.05, appearanceWeight: 0.2 })),
    ).toEqual(["Candidates method", "OKS stddev", "Appearance weight"]);
  });

  it("lists nothing when the worker applies every option", () => {
    expect(
      remoteIgnoredSettings(config({ tracking: true, trackerMethod: "bytetrack" }), ["track_options_v2"]),
    ).toEqual([]);
  });
});
