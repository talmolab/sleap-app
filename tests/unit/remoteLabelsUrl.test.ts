import { describe, it, expect } from "../bun-test";
import {
  canUseRemoteLabelsUrl,
  formatRemoteUrlLabel,
  isAllowedRemoteLabelsHost,
} from "@/lib/remoteLabelsUrl";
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

  it("falls back to uploading a 3.0 file the worker's sleap-nn can't read", () => {
    const opts = {
      activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp",
      hasChanges: false,
      workerFeatures: ["labels_url"],
      visibility: EMBEDDED,
    };
    expect(canUseRemoteLabelsUrl({ ...opts, workerCantReadSlp3: true })).toMatchObject({
      eligible: false,
      reason: "worker-slp3",
    });
    expect(canUseRemoteLabelsUrl({ ...opts, workerCantReadSlp3: false }).eligible).toBe(true);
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
    ).toMatchObject({ eligible: false, reason: "unsafe-url" });

    // Plain http:// and private/loopback IPs are rejected (HTTPS-only + isSafeRemoteUrl).
    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "http://slp.sh/zxQpuC/labels.slp",
        hasChanges: false,
        workerFeatures: ["labels_url"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "unsafe-url" });

    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://127.0.0.1/labels.slp",
        hasChanges: false,
        workerFeatures: ["labels_url"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "unsafe-url" });

    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://169.254.169.254/latest/meta-data",
        hasChanges: false,
        workerFeatures: ["labels_url"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "unsafe-url" });

    // Private auth headers disable direct labels_url (never forward account slp.sh tokens to workers).
    expect(
      canUseRemoteLabelsUrl({
        activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp",
        activeRemoteHeaders: { Authorization: "Bearer secret-account-token" },
        hasChanges: false,
        workerFeatures: ["labels_url"],
        visibility: EMBEDDED,
      }),
    ).toMatchObject({ eligible: false, reason: "private-auth" });
  });

  it("matches sleap-connect labels_fetch.py default allowlist so non-allowlisted HTTPS hosts fall back to upload", () => {
    for (const allowedUrl of [
      "https://slp.sh/zxQpuC/labels.pkg.slp",
      "https://data.slp.sh/datasets/abc/labels.pkg.slp",
      "https://staging.slp.sh/zxQpuC/labels.pkg.slp",
      "https://staging-data.slp.sh/datasets/abc/labels.pkg.slp",
      "https://6b8f5183b4fa98b88e67e59855daf185.r2.cloudflarestorage.com/bucket/labels.pkg.slp",
      "https://sub.6b8f5183b4fa98b88e67e59855daf185.r2.cloudflarestorage.com/bucket/labels.pkg.slp",
    ]) {
      expect(
        canUseRemoteLabelsUrl({
          activeRemoteUrl: allowedUrl,
          hasChanges: false,
          workerFeatures: ["labels_url"],
          visibility: EMBEDDED,
        }),
      ).toMatchObject({ eligible: true, url: allowedUrl });
    }

    for (const blockedUrl of [
      "https://raw.githubusercontent.com/talmolab/sleap/main/tests/data/labels.pkg.slp",
      "https://example.org/files/labels.pkg.slp",
      "https://r2.cloudflarestorage.com/bucket/labels.pkg.slp",
      "https://evilr2.cloudflarestorage.com/bucket/labels.pkg.slp",
      "https://evil.slp.sh/labels.pkg.slp",
    ]) {
      expect(
        canUseRemoteLabelsUrl({
          activeRemoteUrl: blockedUrl,
          hasChanges: false,
          workerFeatures: ["labels_url"],
          visibility: EMBEDDED,
        }),
      ).toMatchObject({ eligible: false, reason: "host-not-allowed" });
    }

    expect(isAllowedRemoteLabelsHost("SLP.SH.")).toBe(true);
    expect(isAllowedRemoteLabelsHost("raw.githubusercontent.com")).toBe(false);
    expect(isAllowedRemoteLabelsHost("")).toBe(false);
  });
});
