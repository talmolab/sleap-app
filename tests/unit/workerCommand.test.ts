import { describe, it, expect } from "../bun-test";
import {
  buildSshTunnelCommand,
  buildWorkerUvxCommand,
  sleapConnectToolSpec,
  SLEAP_CONNECT_PRERELEASE_SPEC,
  SLEAP_CONNECT_TOOL_SPEC,
} from "@/lib/workerCommand";
import { workerExposureBadge } from "@/components/connect/workerBadges";
import { useEnvironmentStore } from "@/stores/environmentStore";
import {
  remoteInferenceVersionWarning,
  remoteTrainingVersionProblem,
  remoteWorkerInferenceProblem,
  remoteWorkerSupportsBbox,
} from "@/lib/remoteVersionGuard";
import { isPrunableOfflineEphemeral, useConnectStore } from "@/stores/connectStore";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import type { WorkerInfo } from "@/lib/protocolV1/client";

const WORKER_04: WorkerInfo = {
  gpuModel: "RTX 4090",
  gpuMemoryMb: 24576,
  gpuCount: 1,
  cudaVersion: "12.4",
  sleapNnVersion: "0.4.0a0",
  sleapIoVersion: "0.10.0a0",
  sleapNnExtras: { backbones: true, export: false, tensorrt: false },
  features: ["shared_folders", "track_options_v2"],
  busy: false,
};

const WORKER_03: WorkerInfo = {
  ...WORKER_04,
  sleapNnVersion: "0.3.5",
  sleapNnExtras: { backbones: false },
  features: ["shared_folders"],
};

describe("workerCommand", () => {
  it("builds single cross-platform uvx commands always pinning >=0.1.0a0 (never 0.0.8) with explicit --local-only / --remote and optional --pair", () => {
    expect(buildWorkerUvxCommand({ channel: "prerelease" })).toBe(
      `uvx --python 3.11 --from "${SLEAP_CONNECT_PRERELEASE_SPEC}" --torch-backend auto sleap-connect serve --local-only`,
    );
    // Even if a caller passes channel: "stable", release/0.2 requires protocol v2 (>=0.1.0a0).
    expect(buildWorkerUvxCommand({ channel: "stable", mode: "local" })).toBe(
      `uvx --python 3.11 --from "${SLEAP_CONNECT_PRERELEASE_SPEC}" --torch-backend auto sleap-connect serve --local-only`,
    );
    expect(buildWorkerUvxCommand({ channel: "prerelease", mode: "remote", pairInvite: "sleap2abc" })).toBe(
      `uvx --python 3.11 --from "${SLEAP_CONNECT_PRERELEASE_SPEC}" --torch-backend auto sleap-connect serve --remote --pair sleap2abc`,
    );
    expect(buildWorkerUvxCommand({ channel: "prerelease", mode: "local", pairInvite: "sleap2abc" })).toContain(
      "sleap-connect serve --local-only --pair sleap2abc",
    );
  });

  it("builds standard SSH port-forwarding command for remote --local-only workers", () => {
    expect(buildSshTunnelCommand()).toBe(
      "ssh -L 9631:127.0.0.1:9631 -L 9632:127.0.0.1:9632 <user>@<host>",
    );
  });

  it("always pins >=0.1.0a0 for a sleap-connect release", () => {
    expect(sleapConnectToolSpec()).toBe(SLEAP_CONNECT_TOOL_SPEC);
    expect(sleapConnectToolSpec({ withNn: true })).toBe(SLEAP_CONNECT_PRERELEASE_SPEC);
    expect(SLEAP_CONNECT_TOOL_SPEC).toBe("sleap-connect>=0.1.0a0");
  });

  it("uses accurate regional relay fallback in workerExposureBadge (never bare relay.sleap.ai)", () => {
    const badge = workerExposureBadge(undefined, "iroh", {
      path: "relayed",
      rttMs: null,
      relayUrl: null,
      connectedAt: 0,
      updatedAt: 0,
    });
    expect(badge?.title).toContain("us.relay.sleap.ai");
    expect(badge?.title).not.toMatch(/(?<![a-z.])relay\.sleap\.ai/);
  });

  it("migrates non-explicit v0 persisted stable channel to prerelease in environmentStore while preserving explicit choices", () => {
    const migrate = useEnvironmentStore.persist.getOptions().migrate;
    expect(typeof migrate).toBe("function");
    expect(useEnvironmentStore.persist.getOptions().version).toBe(1);

    // v0.1.3 upgraders (no explicit choice) migrate from "stable" -> "prerelease".
    const migratedImplicit = migrate!(
      { sleapNnChannel: "stable" },
      0,
    ) as { sleapNnChannel: string };
    expect(migratedImplicit.sleapNnChannel).toBe("prerelease");

    const migratedFalseFlag = migrate!(
      { sleapNnChannel: "stable", sleapNnChannelExplicitlySet: false },
      0,
    ) as { sleapNnChannel: string };
    expect(migratedFalseFlag.sleapNnChannel).toBe("prerelease");

    // Explicit user choice of "stable" for local sleap-nn is preserved.
    const preservedExplicit = migrate!(
      { sleapNnChannel: "stable", sleapNnChannelExplicitlySet: true },
      0,
    ) as { sleapNnChannel: string };
    expect(preservedExplicit.sleapNnChannel).toBe("stable");
  });
});

describe("remoteVersionGuard", () => {
  const WORKER_03_OLD: WorkerInfo = {
    ...WORKER_03,
    sleapNnVersion: "0.3.4",
    features: ["bbox_inference"],
  };
  const WORKER_03_BBOX_INF: WorkerInfo = {
    ...WORKER_03,
    features: ["shared_folders", "bbox_inference"],
  };
  const WORKER_03_TRACK_V2: WorkerInfo = {
    ...WORKER_03,
    features: ["shared_folders", "track_options_v2"],
  };

  it("applies the split policy in remoteWorkerSupportsBbox (0.3.5 CenterNet/SSD vs 0.4.0a0 DETR, bbox_inference or track_options_v2)", () => {
    expect(remoteWorkerSupportsBbox(undefined)).toBe(false);
    expect(remoteWorkerSupportsBbox(WORKER_03_OLD)).toBe(false);
    // CenterNet/SSD training works on 0.3.5 without inference feature
    expect(remoteWorkerSupportsBbox(WORKER_03)).toBe(true);
    // CenterNet/SSD inference requires bbox_inference OR track_options_v2
    expect(remoteWorkerSupportsBbox(WORKER_03, { inference: true })).toBe(false);
    expect(remoteWorkerSupportsBbox(WORKER_03_BBOX_INF, { inference: true })).toBe(true);
    expect(remoteWorkerSupportsBbox(WORKER_03_TRACK_V2, { inference: true })).toBe(true);
    // DETR requires 0.4.0a0 + backbones extra
    expect(remoteWorkerSupportsBbox(WORKER_03_TRACK_V2, { detr: true })).toBe(false);
    expect(
      remoteWorkerSupportsBbox({ ...WORKER_04, sleapNnExtras: { backbones: false } }, { detr: true }),
    ).toBe(false);
    expect(remoteWorkerSupportsBbox(WORKER_04, { detr: true, inference: true })).toBe(true);
  });

  it("allows 0.3.5 CenterNet/SSD training and gates post-training inference on bbox_inference OR track_options_v2", () => {
    const centernetCfg = {
      modelType: "bbox_centernet",
      content: "model_config:\n  head_configs:\n    bbox_centernet:\n      confmaps: {}\n    bbox_detr: null\n",
    };
    const ssdCfg = { modelType: "bbox_ssd" };

    // < 0.3.5 blocked with pinned >=0.1.0a0 hint
    const oldErr = remoteTrainingVersionProblem({
      modelType: "bbox",
      configs: [centernetCfg],
      workerInfo: WORKER_03_OLD,
    });
    expect(oldErr).toContain("0.3.5");
    expect(oldErr).toContain("sleap-connect[nn]>=0.1.0a0");

    // 0.3.5 CenterNet/SSD training without post-inference -> allowed (even when YAML has `bbox_detr: null`)
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [centernetCfg],
        workerInfo: WORKER_03,
        postInference: false,
      }),
    ).toBeNull();
    // YAML fallback path (no `modelType` field): `bbox_detr: null` / `~` is ignored while active `bbox_detr:` is caught
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [{ content: "model_config:\n  head_configs:\n    bbox_centernet:\n      confmaps: {}\n    bbox_detr: null\n" }],
        workerInfo: WORKER_03,
        postInference: false,
      }),
    ).toBeNull();
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [{ content: "model_config:\n  head_configs:\n    bbox_centernet:\n      confmaps: {}\n    bbox_detr: ~\n" }],
        workerInfo: WORKER_03,
        postInference: false,
      }),
    ).toBeNull();
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [{ content: "model_config:\n  head_configs:\n    bbox_detr:\n      detr:\n        hidden_dim: 256\n" }],
        workerInfo: WORKER_03,
        postInference: false,
      }),
    ).toMatch(/DETR.*0\.4\.0a0/);
    expect(
      remoteTrainingVersionProblem({
        modelType: "top_down_bbox",
        configs: [ssdCfg],
        workerInfo: WORKER_03,
        postInference: false,
      }),
    ).toBeNull();

    // 0.3.5 CenterNet/SSD + postInference without feature -> blocked with pinned >=0.1.0a0 hint
    const infErr = remoteTrainingVersionProblem({
      modelType: "bbox",
      configs: [centernetCfg],
      workerInfo: WORKER_03,
      postInference: true,
    });
    expect(infErr).toContain("can't run inference with box models");
    expect(infErr).toContain("sleap-connect[nn]>=0.1.0a0");

    // 0.3.5 CenterNet/SSD + postInference with bbox_inference OR track_options_v2 -> allowed
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [centernetCfg],
        workerInfo: WORKER_03_BBOX_INF,
        postInference: true,
      }),
    ).toBeNull();
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [centernetCfg],
        workerInfo: WORKER_03_TRACK_V2,
        postInference: true,
      }),
    ).toBeNull();
  });

  it("blocks bbox_detr, 0.4 backbones, missing backbones extra, and SLP 3.0 worker-files appropriately", () => {
    const detrRawCfg = { rawYaml: "model_config:\n  head_configs:\n    bbox_detr: {}\n" };
    const detrModelCfg = { modelType: "bbox_detr" };

    // bbox_detr allowed on 0.4.0a0 + backbones
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [detrRawCfg],
        workerInfo: WORKER_04,
      }),
    ).toBeNull();

    // bbox_detr blocked on 0.3.5 even with track_options_v2
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [detrModelCfg],
        workerInfo: WORKER_03_TRACK_V2,
      }),
    ).toMatch(/DETR.*0\.4\.0a0/);

    // bbox_detr blocked on 0.4.0a0 without backbones extra
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [detrModelCfg],
        workerInfo: { ...WORKER_04, sleapNnExtras: { backbones: false } },
      }),
    ).toMatch(/pretrained backbones extra/);

    // pretrained & dinov2_windowed backbones
    expect(
      remoteTrainingVersionProblem({
        modelType: "top_down",
        configs: [{ hyperparams: { backbone: "pretrained" } }],
        workerInfo: WORKER_03,
      }),
    ).toMatch(/0\.4\.0a0/);

    expect(
      remoteTrainingVersionProblem({
        modelType: "top_down",
        configs: [{ hyperparams: { backbone: "dinov2_windowed" } }],
        workerInfo: { ...WORKER_04, sleapNnExtras: { backbones: false } },
      }),
    ).toMatch(/pretrained backbones extra/);

    // worker-file SLP 3.0 labels blocked on 0.3.5, allowed on 0.4.0a0; window labels allowed (downgraded to v2)
    expect(
      remoteTrainingVersionProblem({
        modelType: "single_animal",
        configs: [{}],
        workerInfo: WORKER_03,
        labelsSource: "worker-file",
        isSlp3Labels: true,
      }),
    ).toMatch(/SLP 3\.0/);
    expect(
      remoteTrainingVersionProblem({
        modelType: "single_animal",
        configs: [{}],
        workerInfo: { ...WORKER_04, sleapNnVersion: "0.4.0a4" },
        labelsSource: "worker-file",
        isSlp3Labels: true,
      }),
    ).toMatch(/has 0\.4\.0a4.*Update sleap-nn to 0\.4\.0a5 or newer/);
    for (const sleapNnVersion of ["0.4.0a5", "unknown"]) {
      expect(
        remoteTrainingVersionProblem({
          modelType: "single_animal",
          configs: [{}],
          workerInfo: { ...WORKER_04, sleapNnVersion },
          labelsSource: "worker-file",
          isSlp3Labels: true,
        }),
      ).toBeNull();
    }
    expect(
      remoteTrainingVersionProblem({
        modelType: "single_animal",
        configs: [{}],
        workerInfo: WORKER_03,
        labelsSource: "window",
        isSlp3Labels: true,
      }),
    ).toBeNull();

    // Pending / error states while workerInfo is missing for bbox jobs
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [{}],
        workerInfo: undefined,
        pendingMessage: "Checking…",
      }),
    ).toBe("Checking…");
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [{}],
        workerInfo: undefined,
        workerInfoError: "timeout",
      }),
    ).toContain("didn't report its sleap-nn version");
  });

  it("enforces split policy in remoteWorkerInferenceProblem for worker-file inference", () => {
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["bbox_centernet"], workerInfo: WORKER_03_OLD }),
    ).toContain("0.3.5");
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["bbox_centernet"], workerInfo: WORKER_03 }),
    ).toContain("can't run inference with box models");
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["bbox_centernet"], workerInfo: WORKER_03_BBOX_INF }),
    ).toBeNull();
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["bbox_ssd"], workerInfo: WORKER_03_TRACK_V2 }),
    ).toBeNull();
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["bbox_detr"], workerInfo: WORKER_03_TRACK_V2 }),
    ).toMatch(/DETR.*0\.4\.0a0/);
    expect(
      remoteWorkerInferenceProblem({
        modelHeadTypes: ["bbox_detr"],
        workerInfo: { ...WORKER_04, sleapNnExtras: { backbones: false } },
      }),
    ).toMatch(/pretrained backbones extra/);
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["bbox_detr", "centered_instance"], workerInfo: WORKER_04 }),
    ).toBeNull();
    expect(
      remoteWorkerInferenceProblem({ modelHeadTypes: ["centroid"], workerInfo: WORKER_03, isSlp3Labels: true }),
    ).toMatch(/SLP 3\.0/);
  });

  it("warns for 0.4 inference options on a 0.3 worker without stale Pre-release wording and without flagging CenterNet/SSD box pipelines", () => {
    // CenterNet/SSD box pipelines work on 0.3.5: never flagged as requiring 0.4.0a0
    expect(
      remoteInferenceVersionWarning(
        {
          ...INFERENCE_DEFAULTS,
          pipeline: "bbox",
          videoIndex: 0,
          frameRange: "video",
          modelPaths: [],
        },
        WORKER_03_TRACK_V2,
      ),
    ).toBeNull();
    expect(
      remoteInferenceVersionWarning(
        {
          ...INFERENCE_DEFAULTS,
          pipeline: "top-down-bbox",
          videoIndex: 0,
          frameRange: "video",
          modelPaths: [],
        },
        WORKER_03_TRACK_V2,
      ),
    ).toBeNull();

    const warn = remoteInferenceVersionWarning(
      {
        ...INFERENCE_DEFAULTS,
        videoIndex: 0,
        frameRange: "video",
        integralRefinement: "dark",
        precision: "bf16",
        modelPaths: [],
      },
      WORKER_03,
    );
    expect(warn).toMatch(/DARK peak refinement.*Precision/);
    expect(warn).not.toContain("Pre-release channel");
    expect(warn).toContain("sleap-connect[nn]>=0.1.0a0");

    expect(
      remoteInferenceVersionWarning(
        {
          ...INFERENCE_DEFAULTS,
          videoIndex: 0,
          frameRange: "video",
          integralRefinement: "dark",
          modelPaths: [],
        },
        WORKER_04,
      ),
    ).toBeNull();
  });
});

describe("ephemeral worker pruning", () => {
  it("prunes offline ephemeral workers without active jobs or unseen track results", () => {
    const ephem = {
      nodeId: "ephem-1",
      label: "node1 (SLURM 42)",
      addrs: ["ws://127.0.0.1:9631"],
      pairedAt: "2026-11-28T00:00:00Z",
      ephemeral: true,
    };
    const persistent = {
      nodeId: "persist-1",
      label: "lab-gpu",
      addrs: ["ws://127.0.0.1:9631"],
      pairedAt: "2026-11-28T00:00:00Z",
    };

    expect(isPrunableOfflineEphemeral(ephem, undefined, [])).toBe(true);
    expect(isPrunableOfflineEphemeral(persistent, undefined, [])).toBe(false);
    expect(
      isPrunableOfflineEphemeral(ephem, { status: "connected", route: "iroh" }, []),
    ).toBe(false);
    expect(
      isPrunableOfflineEphemeral(ephem, undefined, [
        {
          workerId: "ephem-1",
          jobId: "j1",
          lastSeq: 0,
          kind: "track",
          label: "Inference",
          source: "window",
          state: "completed",
          seen: false,
          submittedAt: 1,
        },
      ]),
    ).toBe(false);

    useConnectStore.setState({
      pairedWorkers: [ephem, persistent],
      connections: {},
      trackedJobs: [],
    });
    const pruned = useConnectStore.getState().pruneOfflineEphemeralWorkers();
    expect(pruned).toEqual(["ephem-1"]);
    expect(useConnectStore.getState().pairedWorkers.map((w) => w.nodeId)).toEqual(["persist-1"]);
  });
});
