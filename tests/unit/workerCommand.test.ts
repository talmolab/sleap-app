import { describe, it, expect } from "../bun-test";
import {
  buildSshTunnelCommand,
  buildWorkerUvxCommand,
  sleapConnectToolSpec,
  SLEAP_CONNECT_PRERELEASE_SPEC,
  SLEAP_CONNECT_STABLE_SPEC,
} from "@/lib/workerCommand";
import {
  remoteInferenceVersionWarning,
  remoteTrainingVersionProblem,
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
  it("builds single cross-platform uvx commands with explicit --local-only / --remote and optional --pair", () => {
    expect(buildWorkerUvxCommand({ channel: "prerelease" })).toBe(
      `uvx --python 3.11 --from "${SLEAP_CONNECT_PRERELEASE_SPEC}" --torch-backend auto sleap-connect serve --local-only`,
    );
    expect(buildWorkerUvxCommand({ channel: "stable", mode: "local" })).toBe(
      `uvx --python 3.11 --from "${SLEAP_CONNECT_STABLE_SPEC}" --torch-backend auto sleap-connect serve --local-only`,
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

  it("picks channel-appropriate bare sleap-connect tool spec", () => {
    expect(sleapConnectToolSpec("prerelease")).toBe("sleap-connect>=0.1.0a0");
    expect(sleapConnectToolSpec("stable")).toBe("sleap-connect");
  });
});

describe("remoteVersionGuard", () => {
  it("unlocks remote bbox models only on >= 0.4.0a0 + track_options_v2 workers", () => {
    expect(remoteWorkerSupportsBbox(WORKER_04)).toBe(true);
    expect(remoteWorkerSupportsBbox(WORKER_03)).toBe(false);
    expect(remoteWorkerSupportsBbox(undefined)).toBe(false);
  });

  it("blocks 0.4 backbones / missing backbones extra / SLP 3.0 worker-files on 0.3 workers", () => {
    expect(
      remoteTrainingVersionProblem({
        modelType: "bbox",
        configs: [{ rawYaml: "model_config:\n  head_configs:\n    bbox_detr: {}\n" }],
        workerInfo: WORKER_04,
        bboxUnsupportedMessage: "no bbox",
      }),
    ).toBeNull();

    expect(
      remoteTrainingVersionProblem({
        modelType: "top_down",
        configs: [{ hyperparams: { backbone: "pretrained" } }],
        workerInfo: WORKER_03,
        bboxUnsupportedMessage: "no bbox",
      }),
    ).toMatch(/0\.4\.0a0/);

    expect(
      remoteTrainingVersionProblem({
        modelType: "top_down",
        configs: [{ hyperparams: { backbone: "dinov2_windowed" } }],
        workerInfo: { ...WORKER_04, sleapNnExtras: { backbones: false } },
        bboxUnsupportedMessage: "no bbox",
      }),
    ).toMatch(/pretrained backbones extra/);

    expect(
      remoteTrainingVersionProblem({
        modelType: "single_animal",
        configs: [{}],
        workerInfo: WORKER_03,
        labelsSource: "worker-file",
        isSlp3Labels: true,
        bboxUnsupportedMessage: "no bbox",
      }),
    ).toMatch(/SLP 3\.0/);
  });

  it("warns when 0.4 inference options target a 0.3 worker", () => {
    expect(
      remoteInferenceVersionWarning(
        {
          ...INFERENCE_DEFAULTS,
          videoIndex: 0,
          frameRange: "video",
          integralRefinement: "dark",
          precision: "bf16",
          modelPaths: [],
        },
        WORKER_03,
      ),
    ).toMatch(/DARK peak refinement.*Precision/);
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
