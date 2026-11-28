import { describe, it, expect } from "../bun-test";
import { canUseRemoteLabelsUrl, formatRemoteUrlLabel } from "@/lib/remoteLabelsUrl";
import type { VideoVisibility } from "@/lib/remoteVisibility";

const EMBEDDED: VideoVisibility[] = [
  { index: 0, local: "labels.slp", worker: null, visible: false, embedded: true },
  { index: 1, local: "labels.slp", worker: null, visible: false, embedded: true },
];

const EXTERNAL: VideoVisibility[] = [
  { index: 0, local: "/data/a.mp4", worker: "/mnt/a.mp4", visible: true },
];

describe("formatRemoteUrlLabel", () => {
  it("formats slp.sh links concisely and strips query tokens", () => {
    expect(formatRemoteUrlLabel("https://slp.sh/zxQpuC/labels.slp")).toBe("slp.sh/zxQpuC");
    expect(formatRemoteUrlLabel("https://example.org/files/run.pkg.slp?token=secret")).toBe(
      "example.org/files/run.pkg.slp",
    );
  });
});

describe("canUseRemoteLabelsUrl", () => {
  it("is eligible for an unmodified embedded remote package when worker supports labels_url", () => {
    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp",
        hasChanges: false,
        workerFeatures: ["shared_folders", "labels_url"],
        visibility: EMBEDDED,
      }),
    ).toEqual({
      eligible: true,
      url: "https://slp.sh/zxQpuC/labels.slp",
      displayLabel: "slp.sh/zxQpuC",
    });
  });

  it("rejects unsaved edits, unsupported workers, external videos, and non-http URLs", () => {
    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp",
        hasChanges: true,
        workerFeatures: ["labels_url"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "unsaved-edits" });

    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp",
        hasChanges: false,
        workerFeatures: ["shared_folders"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "worker-unsupported" });

    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp",
        hasChanges: false,
        workerFeatures: ["labels_url"],
        visibility: EXTERNAL,
      }),
    ).toMatchObject({ eligible: false, reason: "external-videos" });

    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "file:///etc/passwd",
        hasChanges: false,
        workerFeatures: ["labels_url"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "no-url" });
  });
});
